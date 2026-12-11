import { useEffect, useState, type FormEvent } from "react";
import { Link, useLoaderData, useRevalidator, type LoaderFunctionArgs } from "react-router";
import { promptSummary } from "../../../src/ai/limits";
import type { CalendarData, CalendarEntryInput, CalendarEntryItem, CalendarInput, CalendarItem, CalendarRecurrenceInput, CalendarRecurrenceItem } from "../../../src/web/admin-types";
import { MarkdownField } from "../markdown";
import { api, load, tapi } from "../api";
import { checked, field, useAction, useFlash, useTenant } from "../ui";

export const loader = ({ params, request }: LoaderFunctionArgs) => load<CalendarData>(`${tapi(params.tenant!)}/calendar`, request);

/** Server timestamps are UTC 'YYYY-MM-DD HH:MM:SS'; the page shows and edits local time. */
const toDate = (utc: string) => new Date(`${utc.replace(" ", "T")}Z`);
const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const inputValue = (d: Date) => `${dayKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

const BADGE: Record<CalendarEntryItem["state"], string> = {
  scheduled: "draft",
  writing: "running",
  review: "review",
  published: "published",
  failed: "failed",
  removed: "skipped",
};
const StateBadge = ({ state }: { state: CalendarEntryItem["state"] }) => <span className={`badge b-${BADGE[state]}`}>{state}</span>;

/** Runs a change, reloads the page data and shows a message. */
function useSave() {
  const tenant = useTenant();
  const { revalidate } = useRevalidator();
  const { notify } = useFlash();
  const [busy, run] = useAction();
  const save = (path: string, method: "POST" | "PUT" | "DELETE", body: unknown, message: string, done?: () => void) =>
    run(async () => {
      await api(`${tapi(tenant.slug)}/calendar${path}`, { method, body });
      done?.();
      await revalidate();
      notify(message);
    });
  return [busy, save] as const;
}

export function Component() {
  const data = useLoaderData() as CalendarData;
  const tenant = useTenant();
  const { revalidate, state } = useRevalidator();

  // Keep the statuses current while the page is open. A due recurring prompt gets its entry a moment later, so look again soon.
  const writing = data.calendars.some(
    (c) => c.entries.some((e) => e.state === "writing") || c.recurrences.some((r) => toDate(r.nextAt).getTime() <= Date.now()),
  );
  useEffect(() => {
    const timer = setInterval(() => state === "idle" && revalidate(), writing ? 3000 : 30_000);
    return () => clearInterval(timer);
  }, [writing, state, revalidate]);

  return (
    <div key={tenant.slug}>
      <h1>Publication calendar</h1>
      <div className="panel">
        <p style={{ margin: 0 }}>
          Plan a series: give each article a subject and a date. At that time the AI starts writing it, and publishes it a minute or so later.
          You get an email for each published article and one when the whole series is published.
          A recurring prompt is written again every few days, each time on a subject the site hasn't covered yet.
        </p>
      </div>
      {data.warning && <div className="flash warn">{data.warning}</div>}
      {!data.mailConfigured && (
        <div className="flash warn">
          Email isn't set up on this server, so nothing is sent yet. Set <code>SMTP_URL</code> (and optionally <code>MAIL_FROM</code>) and restart; waiting notifications are sent then.
        </div>
      )}
      <Month data={data} />
      {data.calendars.map((c) => <Series key={c.id} c={c} />)}
      <h2>New series</h2>
      <SeriesForm defaultEmail={data.defaultEmail} />
    </div>
  );
}

const shiftMonth = (month: Date, n: number) => new Date(month.getFullYear(), month.getMonth() + n, 1);

/**
 * The dates between `from` and `to` on which a recurring prompt will run. They aren't entries yet (the server adds
 * one when it is due), and like the server this steps in whole days of UTC time from `nextAt`.
 */
function upcoming(r: CalendarRecurrenceItem, from: Date, to: Date) {
  const step = r.everyDays * 86_400_000;
  const first = toDate(r.nextAt).getTime();
  const dates: Date[] = [];
  for (let t = first + Math.max(0, Math.ceil((from.getTime() - first) / step)) * step; t < to.getTime(); t += step) dates.push(new Date(t));
  return dates;
}

/** Month view of every series' publication dates, including the coming runs of recurring prompts. */
function Month({ data }: { data: CalendarData }) {
  const [month, setMonth] = useState(() => new Date(new Date().getFullYear(), new Date().getMonth(), 1));
  const shift = (n: number) => setMonth(shiftMonth(month, n));
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const offset = (month.getDay() + 6) % 7; // weeks start on Monday
  const byDay = new Map<string, (CalendarEntryItem & { series: string })[]>();
  const all = data.calendars.flatMap((c) => c.entries.map((e) => ({ ...e, series: c.name })));
  for (const e of all.sort((a, b) => a.publishAt.localeCompare(b.publishAt))) {
    const key = dayKey(toDate(e.publishAt));
    byDay.set(key, [...(byDay.get(key) ?? []), e]);
  }
  const nextMonth = shiftMonth(month, 1);
  const planned = data.calendars
    .flatMap((c) => c.recurrences.flatMap((r) => upcoming(r, month, nextMonth).map((date) => ({ date, r, series: c.name }))))
    .sort((a, b) => a.date.getTime() - b.date.getTime());
  const plannedByDay = new Map<string, typeof planned>();
  for (const p of planned) {
    const key = dayKey(p.date);
    plannedByDay.set(key, [...(plannedByDay.get(key) ?? []), p]);
  }
  return (
    <div className="panel">
      <div className="actions" style={{ marginTop: 0 }}>
        <button className="sm sec" onClick={() => shift(-1)} aria-label="Previous month">←</button>
        <strong>{month.toLocaleDateString(undefined, { month: "long", year: "numeric" })}</strong>
        <button className="sm sec" onClick={() => shift(1)} aria-label="Next month">→</button>
      </div>
      <div className="mt-3 grid grid-cols-7 gap-1 text-xs">
        {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => <div key={d} className="font-semibold text-slate-500">{d}</div>)}
        {Array.from({ length: offset }, (_, i) => <div key={`o${i}`} />)}
        {Array.from({ length: days }, (_, i) => {
          const key = dayKey(new Date(month.getFullYear(), month.getMonth(), i + 1));
          return (
            <div key={key} className={`min-h-20 min-w-0 rounded-md border p-1 ${key === dayKey(new Date()) ? "border-brand-500" : "border-slate-200"}`}>
              <div className="text-slate-400">{i + 1}</div>
              {byDay.get(key)?.map((e) => (
                <div key={e.id} className="mt-1 truncate" title={`${e.series}: ${promptSummary(e.subject)} (${e.state})`}>
                  <StateBadge state={e.state} /> {e.state === "scheduled" ? e.series : promptSummary(e.subject)}
                </div>
              ))}
              {plannedByDay.get(key)?.map(({ r, series }) => (
                <div key={`r${r.id}`} className="mt-1 truncate text-slate-500" title={`${series}: ${promptSummary(r.prompt)} (recurring, not written yet)`}>
                  ↻ {series}
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SeriesForm({ c, defaultEmail, done }: { c?: CalendarItem; defaultEmail: string; done?: () => void }) {
  const [busy, save] = useSave();
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const body: CalendarInput = { name: field(fd, "name"), notifyEmail: field(fd, "notifyEmail"), coverImage: checked(fd, "coverImage") };
    save(c ? `/${c.id}` : "", c ? "PUT" : "POST", body, c ? "Series saved." : "Series created. Now add its articles.", () => {
      if (!c) form.reset();
      done?.();
    });
  };
  return (
    <form onSubmit={submit} className="panel">
      <div className="row">
        <div>
          <label>Series name</label>
          <input name="name" required maxLength={100} defaultValue={c?.name} placeholder="Winter spices" />
        </div>
        <div>
          <label>Send emails to</label>
          <input type="email" name="notifyEmail" required defaultValue={c?.notifyEmail ?? defaultEmail} />
        </div>
      </div>
      <label className="check"><input type="checkbox" name="coverImage" defaultChecked={c?.coverImage} /> Generate a cover image for each article</label>
      <p className="actions">
        <button disabled={busy}>{c ? "Save series" : "Create series"}</button>
        {c && <button type="button" className="sec" onClick={done}>Cancel</button>}
      </p>
    </form>
  );
}

function Series({ c }: { c: CalendarItem }) {
  const [busy, save] = useSave();
  const [editing, setEditing] = useState(false);
  const published = c.entries.filter((e) => e.state === "published").length;
  const remove = () => {
    if (confirm(`Delete the series “${c.name}”? Articles already written are kept.`)) save(`/${c.id}`, "DELETE", {}, "Series deleted.");
  };
  return (
    <section>
      <h2>
        {c.name}{" "}
        <span className="muted">{published} of {c.entries.length} published · emails to {c.notifyEmail}{c.finishedAt ? " · finished, email sent" : ""}</span>
      </h2>
      {c.emailError && <div className="flash err">The “series finished” email failed: {c.emailError}</div>}
      <p className="actions">
        <button className="sm sec" onClick={() => setEditing(!editing)}>Edit series</button>
        <button className="sm danger" onClick={remove} disabled={busy}>Delete series</button>
      </p>
      {editing && <SeriesForm c={c} defaultEmail={c.notifyEmail} done={() => setEditing(false)} />}
      {c.entries.length > 0 && (
        <table className="mb-3">
          <thead><tr><th>Date</th><th>Subject</th><th>Status</th><th></th></tr></thead>
          <tbody>{c.entries.map((e) => <Entry key={e.id} e={e} />)}</tbody>
        </table>
      )}
      <EntryForm calendarId={c.id} />
      <h3>Recurring prompts</h3>
      {c.recurrences.map((r) => <Recurrence key={r.id} r={r} />)}
      <RecurrenceForm calendarId={c.id} />
    </section>
  );
}

function Entry({ e }: { e: CalendarEntryItem }) {
  const tenant = useTenant();
  const [busy, save] = useSave();
  const [editing, setEditing] = useState(false);
  const pending = e.state === "scheduled" || e.state === "failed";
  if (editing && pending) {
    return <tr><td colSpan={4}><EntryForm entry={e} done={() => setEditing(false)} /></td></tr>;
  }
  const remove = () => {
    if (confirm("Remove this entry from the calendar? An article already written is kept.")) save(`/entries/${e.id}`, "DELETE", {}, "Entry removed.");
  };
  return (
    <tr>
      <td className="muted">{toDate(e.publishAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</td>
      <td>
        {promptSummary(e.subject, 200)}
        {e.recurring && <span className="muted"> (recurring)</span>}
        {e.articleId && <div className="muted">→ <Link to={`/${tenant.slug}/articles/${e.articleId}`}>{e.articleTitle}</Link></div>}
        {e.error && <div className="muted">{e.error}</div>}
        {e.emailError && <div className="muted">Email failed: {e.emailError}</div>}
      </td>
      <td><StateBadge state={e.state} />{e.emailedAt && <span className="muted"> emailed</span>}</td>
      <td>
        <div className="flex justify-end gap-1">
          {pending && <button className="sm sec" onClick={() => setEditing(true)}>Edit</button>}
          {pending && (
            <button className="sm sec" disabled={busy} onClick={() => save(`/entries/${e.id}/now`, "POST", {}, "Writing starts now.")}>
              {e.state === "failed" ? "Retry now" : "Publish now"}
            </button>
          )}
          {e.state !== "writing" && <button className="sm sec" disabled={busy} onClick={remove}>Remove</button>}
        </div>
      </td>
    </tr>
  );
}

/** Adds an article to a series, or changes one that hasn't been written yet. */
function EntryForm({ calendarId, entry, done }: { calendarId?: number; entry?: CalendarEntryItem; done?: () => void }) {
  const [busy, save] = useSave();
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const when = new Date(field(fd, "publishAt"));
    const body: CalendarEntryInput = {
      subject: field(fd, "subject"),
      instructions: field(fd, "instructions"),
      publishAt: Number.isNaN(when.getTime()) ? "" : when.toISOString(),
    };
    save(entry ? `/entries/${entry.id}` : `/${calendarId}/entries`, entry ? "PUT" : "POST", body, entry ? "Entry saved." : "Article scheduled.", () => {
      if (!entry) form.reset();
      done?.();
    });
  };
  return (
    <form onSubmit={submit} className={entry ? "" : "panel"}>
      <MarkdownField label="Prompt" name="subject" required rows={6} defaultValue={entry?.subject} placeholder="How to store saffron" />
      <div className="row">
        <div>
          <label>Publication date and time</label>
          <input type="datetime-local" name="publishAt" required defaultValue={entry ? inputValue(toDate(entry.publishAt)) : ""} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm" />
        </div>
      </div>
      <MarkdownField label={<>Instructions <span className="muted">(optional)</span></>} name="instructions" rows={5} defaultValue={entry?.instructions} placeholder="Angle, points to cover, tags to use…" />
      <p className="actions">
        <button className="sm" disabled={busy}>{entry ? "Save" : "+ Add article"}</button>
        {entry && <button type="button" className="sm sec" onClick={done}>Cancel</button>}
      </p>
    </form>
  );
}

function Recurrence({ r }: { r: CalendarRecurrenceItem }) {
  const [busy, save] = useSave();
  const [editing, setEditing] = useState(false);
  if (editing) return <RecurrenceForm recurrence={r} done={() => setEditing(false)} />;
  const stop = () => {
    if (confirm("Stop repeating this prompt? Articles already written are kept.")) save(`/recurrences/${r.id}`, "DELETE", {}, "Recurring prompt removed.");
  };
  return (
    <div className="panel flex items-center justify-between gap-2">
      <div className="min-w-0">
        <div>{promptSummary(r.prompt, 200)}</div>
        <div className="muted">
          Every {r.everyDays === 1 ? "day" : `${r.everyDays} days`} · next {toDate(r.nextAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
        </div>
      </div>
      <div className="flex gap-1">
        <button className="sm sec" onClick={() => setEditing(true)}>Edit</button>
        <button className="sm sec" disabled={busy} onClick={stop}>Stop</button>
      </div>
    </div>
  );
}

/** Adds a recurring prompt to a series, or changes one. */
function RecurrenceForm({ calendarId, recurrence: r, done }: { calendarId?: number; recurrence?: CalendarRecurrenceItem; done?: () => void }) {
  const [busy, save] = useSave();
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const when = new Date(field(fd, "nextAt"));
    const body: CalendarRecurrenceInput = {
      prompt: field(fd, "prompt"),
      instructions: field(fd, "instructions"),
      everyDays: Number(field(fd, "everyDays")),
      nextAt: Number.isNaN(when.getTime()) ? "" : when.toISOString(),
    };
    save(r ? `/recurrences/${r.id}` : `/${calendarId}/recurrences`, r ? "PUT" : "POST", body, r ? "Recurring prompt saved." : "Recurring prompt added.", () => {
      if (!r) form.reset();
      done?.();
    });
  };
  return (
    <form onSubmit={submit} className="panel">
      <MarkdownField label="Prompt" name="prompt" required rows={6} defaultValue={r?.prompt} placeholder="Create an original recipe using spices" />
      <div className="row">
        <div>
          <label>Repeat every (days)</label>
          <input type="number" name="everyDays" required min={1} max={365} defaultValue={r?.everyDays ?? 7} />
        </div>
        <div>
          <label>{r ? "Next article" : "First article"}</label>
          <input type="datetime-local" name="nextAt" required defaultValue={r ? inputValue(toDate(r.nextAt)) : ""} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm" />
        </div>
      </div>
      <MarkdownField label={<>Instructions <span className="muted">(optional)</span></>} name="instructions" rows={5} defaultValue={r?.instructions} placeholder="Angle, points to cover, tags to use…" />
      <p className="actions">
        <button className="sm" disabled={busy}>{r ? "Save" : "+ Add recurring prompt"}</button>
        {r && <button type="button" className="sm sec" onClick={done}>Cancel</button>}
      </p>
    </form>
  );
}
