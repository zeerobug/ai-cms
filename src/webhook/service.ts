import crypto from "node:crypto";
import type { ArticleRow, Repo, Tenant } from "../repo.js";
import { safeJson } from "../repo.js";

/** The JSON body of an `article.published` webhook request. */
export interface ArticlePublishedPayload {
  event: "article.published";
  /** Stable per article and site: use it to ignore a request you have already handled. */
  id: string;
  site: { slug: string; name: string; url: string };
  article: {
    id: number;
    slug: string;
    title: string;
    /** The article's summary, else its meta description ('' when it has neither). */
    excerpt: string;
    /** Public URL of the article. */
    url: string;
    /** Absolute URL of the cover image, or null when the article has none. */
    imageUrl: string | null;
    imageAlt: string;
    tags: string[];
    /** UTC, ISO 8601. */
    publishedAt: string;
  };
}

export interface WebhookOptions {
  /** Where to POST ('' = off). */
  url: string;
  /** When set, requests carry `X-AICMS-Signature: sha256=<hex HMAC of the body>`. */
  secret?: string;
  fetch?: typeof fetch;
  debounceMs?: number;
  timeoutMs?: number;
  /** The public root URL of a site, or null when it has none yet (nothing is sent until it does). */
  siteRoot: (t: Tenant) => string | null;
  /** Resolves when the public site is safe to link to (e.g. after a pending static deploy). */
  settle?: (tenantId: number) => Promise<void>;
}

export const signBody = (secret: string, body: string) => `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;

/** Absolute URL for an image stored as an https URL or as the site's own `/media/...` path. */
export function absoluteImageUrl(root: string, imageUrl: string): string | null {
  if (!imageUrl) return null;
  if (/^https:\/\//i.test(imageUrl)) return imageUrl;
  return imageUrl.startsWith("/") ? `${root}${imageUrl}` : null;
}

export function articlePublishedPayload(t: Tenant, a: ArticleRow, root: string): ArticlePublishedPayload {
  return {
    event: "article.published",
    id: `${t.slug}:${a.id}`,
    site: { slug: t.slug, name: t.name, url: root },
    article: {
      id: a.id,
      slug: a.slug,
      title: a.title,
      excerpt: a.summary || a.seo_description,
      url: `${root}/a/${encodeURIComponent(a.slug)}`,
      imageUrl: absoluteImageUrl(root, a.image_url),
      imageAlt: a.image_alt,
      tags: safeJson<string[]>(a.tags, []),
      publishedAt: `${(a.published_at ?? "").replace(" ", "T")}Z`,
    },
  };
}

/**
 * Sends an `article.published` webhook (e.g. to n8n, which posts it to a Facebook Page) for every
 * article published after the URL was configured, from the admin, the REST API or an AI job.
 *
 * Like auto-posting (social/service.ts) it runs on `Repo.onSiteChange`, debounced, after a pending
 * static deploy. Each delivery row is created *before* the request and failures are not retried,
 * so a receiver that posts to a social network never posts an article twice.
 */
export class WebhookService {
  private timers = new Map<number, NodeJS.Timeout>();
  private queues = new Map<number, Promise<void>>();
  private debounceMs: number;
  private fetch: typeof fetch;
  private settle: (tenantId: number) => Promise<void>;

  constructor(
    private repo: Repo,
    private opts: WebhookOptions,
  ) {
    this.debounceMs = opts.debounceMs ?? 15_000;
    this.fetch = opts.fetch ?? fetch;
    this.settle = opts.settle ?? (async () => {});
    // Record when the URL was configured now, so articles published before that are never sent.
    if (opts.url) repo.webhookSince(opts.url);
  }

  get enabled() {
    return !!this.opts.url;
  }

  /** Called on every public-site change: schedules a debounced run. */
  schedule(tenantId: number) {
    if (!this.enabled) return;
    clearTimeout(this.timers.get(tenantId));
    const timer = setTimeout(() => {
      this.timers.delete(tenantId);
      const tail = (this.queues.get(tenantId) ?? Promise.resolve())
        .then(() => this.run(tenantId))
        .catch((e) => console.error("[webhook]", e))
        .finally(() => {
          if (this.queues.get(tenantId) === tail) this.queues.delete(tenantId);
        });
      this.queues.set(tenantId, tail);
    }, this.debounceMs);
    timer.unref?.();
    this.timers.set(tenantId, timer);
  }

  /** Resolves once nothing is scheduled or running (tests, graceful shutdown). */
  async idle() {
    while (this.timers.size || this.queues.size) {
      await Promise.all([...this.queues.values()]);
      if (this.timers.size) await new Promise((r) => setTimeout(r, Math.min(this.debounceMs, 50) + 1));
    }
  }

  private async run(tenantId: number) {
    await this.settle(tenantId);
    const t = this.repo.tenantById(tenantId);
    const root = t && this.opts.siteRoot(t);
    if (!t || !root) return; // no public address yet: the next change tries again
    const url = this.opts.url;
    const since = this.repo.webhookSince(url);
    for (;;) {
      const batch = this.repo.articlesForWebhook(t.id, url, since);
      if (!batch.length) return;
      for (const article of batch) {
        const id = this.repo.createWebhookDelivery(t.id, article.id, url);
        await this.send(t, article, root, id);
      }
    }
  }

  private async send(t: Tenant, article: ArticleRow, root: string, id: number) {
    const payload = articlePublishedPayload(t, article, root);
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "ai-cms-webhook/1",
      "x-aicms-event": payload.event,
      "x-aicms-delivery": payload.id,
    };
    if (this.opts.secret) headers["x-aicms-signature"] = signBody(this.opts.secret, body);
    try {
      const res = await this.fetch(this.opts.url, { method: "POST", headers, body, signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000) });
      if (res.ok) this.repo.finishWebhookDelivery(t.id, id, { status: "sent", httpStatus: res.status });
      else {
        const text = (await res.text().catch(() => "")).slice(0, 300);
        this.repo.finishWebhookDelivery(t.id, id, { status: "failed", httpStatus: res.status, error: `HTTP ${res.status}${text ? `: ${text}` : ""}` });
        console.error(`[webhook] ${payload.id} failed: HTTP ${res.status}`);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.repo.finishWebhookDelivery(t.id, id, { status: "failed", error: msg.slice(0, 500) });
      console.error(`[webhook] ${payload.id} failed: ${msg}`);
    }
  }
}
