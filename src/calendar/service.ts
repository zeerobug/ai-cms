import { promptSummary } from "../ai/limits.js";
import type { AiService } from "../ai/service.js";
import type { Mailer } from "../mail/mailer.js";
import { safeJson, type ArticleRow, type CalendarRow, type Repo, type Tenant } from "../repo.js";
import { can } from "../tenancy.js";

/** Attempts per email before giving up; the wait doubles each time (1, 2, 4 … 256 minutes). */
export const MAX_MAIL_ATTEMPTS = 10;

/**
 * Publication calendar: when an entry is due, the AI writes an article on its subject (under the
 * site's normal AI policy, on behalf of the person who created the calendar), and the calendar's
 * address is emailed when each article goes live and once when all of them have. A series can also
 * hold recurring prompts, which add an entry every N days (such a series never "finishes").
 *
 * Everything is driven by `tick()`, which reads its state from the database, so a restart loses
 * nothing: overdue entries are written on the next tick and unsent emails are sent then. A site
 * writes one calendar article at a time, so a backlog doesn't start all at once.
 */
export class CalendarService {
  private timer?: NodeJS.Timeout;
  private soon?: NodeJS.Timeout;
  private current: Promise<void> | null = null;
  private again = false;

  /**
   * @param opts.mailer null = email isn't configured; notifications wait until it is.
   * @param opts.articleUrl the article's public address, or null when the site has none.
   */
  constructor(
    private repo: Repo,
    private ai: AiService,
    private opts: { mailer: Mailer | null; articleUrl: (t: Tenant, a: ArticleRow) => string | null },
  ) {}

  get mailConfigured() {
    return !!this.opts.mailer;
  }

  /** Starts the scheduler (the server does; tests call `tick()` themselves). */
  start(intervalMs = 30_000) {
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
    this.poke();
  }

  /** Runs a tick shortly, when the scheduler is on (e.g. after an article was published). */
  poke() {
    if (!this.timer || this.soon) return;
    this.soon = setTimeout(() => {
      this.soon = undefined;
      void this.tick();
    }, 1000);
    this.soon.unref?.();
  }

  /** Does everything that is due. Calls made while one is running are folded into one more pass. */
  tick(): Promise<void> {
    if (this.current) {
      this.again = true;
      return this.current;
    }
    this.current = (async () => {
      try {
        do {
          this.again = false;
          this.collectResults();
          this.addRecurring();
          this.startDue();
          this.notePublished();
          await this.sendMail();
        } while (this.again);
      } catch (e) {
        console.error("[calendar]", e);
      } finally {
        this.current = null;
      }
    })();
    return this.current;
  }

  /** Records the outcome of finished writing jobs. */
  private collectResults() {
    for (const e of this.repo.calendarEntriesWriting()) {
      const job = e.job_id ? this.repo.job(e.tenant_id, e.job_id) : undefined;
      if (job?.status === "queued" || job?.status === "running") continue;
      const articleId = job?.status === "succeeded" ? safeJson<{ articleId?: number }>(job.result, {}).articleId : undefined;
      if (articleId) this.repo.finishCalendarEntry(e.tenant_id, e.id, { articleId });
      else this.repo.finishCalendarEntry(e.tenant_id, e.id, { error: job?.error ?? "Writing was interrupted." });
    }
  }

  /** Turns each due recurring prompt into an entry, which is then written like any other. */
  private addRecurring() {
    for (const r of this.repo.dueCalendarRecurrences()) this.repo.spawnCalendarEntry(r);
  }

  private startDue() {
    for (const e of this.repo.dueCalendarEntries()) {
      if (this.repo.calendarBusy(e.tenant_id)) continue;
      // Claim first: if anything below fails, the entry can't be written twice.
      if (!this.repo.claimCalendarEntry(e.tenant_id, e.id)) continue;
      try {
        const t = this.repo.tenantById(e.tenant_id)!;
        const calendar = this.repo.calendar(t.id, e.calendar_id)!;
        // Permissions are checked when the article is due, not just when it was scheduled.
        const userId = calendar.user_id;
        const role = userId ? this.repo.roleFor(userId, t.id) : null;
        if (!role || !can(role, "article.publish")) throw new Error("The person who created this calendar can no longer publish on this site.");
        const jobId = this.ai.requestArticle(t, { userId, role }, {
          topic: e.subject,
          instructions: e.instructions,
          publish: true,
          newSubject: !!e.recurring,
          coverImage: !!calendar.cover_image,
        });
        this.repo.setCalendarEntryJob(t.id, e.id, jobId);
        void this.ai.wait(jobId).then(() => this.poke());
      } catch (err) {
        this.repo.finishCalendarEntry(e.tenant_id, e.id, { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /** Marks entries whose article is live, whether the AI published it or a person did after review. */
  private notePublished() {
    for (const e of this.repo.newlyPublishedCalendarEntries()) this.repo.markCalendarEntryPublished(e.tenant_id, e.id);
  }

  private async sendMail() {
    const mailer = this.opts.mailer;
    if (!mailer) return;
    for (const e of this.repo.calendarEntriesToNotify(MAX_MAIL_ATTEMPTS)) {
      const t = this.repo.tenantById(e.tenant_id);
      const calendar = this.repo.calendar(e.tenant_id, e.calendar_id);
      const article = e.article_id ? this.repo.article(e.tenant_id, e.article_id) : undefined;
      if (!t || !calendar) continue;
      const title = article?.title ?? promptSummary(e.subject);
      const url = article && this.opts.articleUrl(t, article);
      const { total, published } = this.repo.calendarProgress(t.id, calendar.id);
      await this.deliver(
        mailer,
        calendar,
        {
          to: calendar.notify_email,
          subject: `Published: ${title}`,
          text: [
            `“${title}” has been published on ${t.name}.`,
            url ? url : "",
            `Calendar: ${calendar.name} (${published} of ${total} published)`,
            `Subject: ${promptSummary(e.subject)}`,
          ].filter(Boolean).join("\n\n"),
        },
        (error) => this.repo.recordCalendarEntryMail(t.id, e.id, error),
      );
    }
    for (const calendar of this.repo.calendarsToNotify(MAX_MAIL_ATTEMPTS)) {
      const t = this.repo.tenantById(calendar.tenant_id);
      if (!t) continue;
      const entries = this.repo.calendarEntries(t.id, calendar.id);
      await this.deliver(
        mailer,
        calendar,
        {
          to: calendar.notify_email,
          subject: `Series finished: ${calendar.name}`,
          text: [
            `Every article in “${calendar.name}” has been published on ${t.name}.`,
            entries.map((e) => {
              const a = e.article_id ? this.repo.article(t.id, e.article_id) : undefined;
              const url = a && this.opts.articleUrl(t, a);
              return `- ${a?.title ?? promptSummary(e.subject)}${url ? `\n  ${url}` : ""}`;
            }).join("\n"),
          ].join("\n\n"),
        },
        (error) => this.repo.recordCalendarMail(t.id, calendar.id, error),
      );
    }
  }

  private async deliver(mailer: Mailer, calendar: CalendarRow, msg: Parameters<Mailer>[0], record: (error: string | null) => void) {
    try {
      await mailer(msg);
      record(null);
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      console.error(`[calendar] email for “${calendar.name}” failed:`, message);
      record(message);
    }
  }
}

