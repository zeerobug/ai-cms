import type { ArticleRow, Repo, Tenant } from "../repo.js";
import { safeJson } from "../repo.js";
import { config } from "../config.js";
import { SOCIAL_NETWORKS, type SocialNetwork } from "../tenancy.js";
import { decryptSecret, encryptSecret } from "../util/secrets.js";
import { MEDIA_FILE_RE } from "../content/media.js";
import crypto from "node:crypto";
import {
  composePost,
  composeXPost,
  exchangeXCode,
  networkGap,
  pkcePair,
  refreshXToken,
  xAuthMode,
  xAuthorizeUrl,
  xUsername,
  type PostImage,
  type SocialCreds,
  type SocialIds,
  type SocialPoster,
  type XCreds,
} from "./networks.js";

/** A "Connect X" sign-in waiting for X to send the person back (in memory: a restart just means clicking Connect again). */
interface PendingXConnect {
  tenantId: number;
  userId: number;
  verifier: string;
  redirectUri: string;
  expires: number;
}
const CONNECT_TTL_MS = 15 * 60_000;
/** Renew the X access token when it has less than this left. */
const REFRESH_MARGIN_MS = 5 * 60_000;

export class SocialError extends Error {
  constructor(message: string, public status = 409) {
    super(message);
  }
}

/**
 * Shares published articles on LinkedIn, X and Facebook, in-process like deploys and AI jobs.
 *
 * Automatic posting is driven by `Repo.onSiteChange` (so it covers articles published from the admin,
 * the REST API and AI jobs alike): a debounced run posts every article that was published since the
 * owner turned auto-posting on (`settings.social.autoSince`) and has no attempt yet on a network.
 * Each attempt is a `social_posts` row created *before* the request, so a crash or failure never
 * leads to a second automatic post; a failed attempt is retried only by a person.
 */
export class SocialService {
  private timers = new Map<number, NodeJS.Timeout>();
  private queues = new Map<number, Promise<void>>();
  private autoQueued = new Set<number>();
  private debounceMs: number;

  /**
   * @param opts.compose writes the hook + closing question for an X post (AI); null = use the plain wording.
   * @param opts.settle resolves when the public site is safe to link to (e.g. after a pending static deploy).
   */
  constructor(
    private repo: Repo,
    private poster: SocialPoster,
    opts: {
      debounceMs?: number;
      settle?: (tenantId: number) => Promise<void>;
      compose?: (t: Tenant, articleId: number, maxChars: number) => Promise<{ hook: string; question: string } | null>;
      /** fetch for X's OAuth endpoints (token exchange/refresh, account name); tests pass a fake. */
      fetch?: typeof fetch;
    } = {},
  ) {
    this.debounceMs = opts.debounceMs ?? 15_000;
    this.fetch = opts.fetch ?? ((...a) => fetch(...a));
    this.settle = opts.settle ?? (async () => {});
    this.compose = opts.compose ?? (async () => null);
  }
  private compose: (t: Tenant, articleId: number, maxChars: number) => Promise<{ hook: string; question: string } | null>;
  private settle: (tenantId: number) => Promise<void>;
  private fetch: typeof fetch;
  private pendingX = new Map<string, PendingXConnect>();

  // ---- credentials -----------------------------------------------------------

  /** The tenant's stored credentials. `unreadable` = stored but can't be decrypted (APP_SECRET changed). */
  credentials(tenantId: number): { creds: SocialCreds; unreadable: boolean } {
    const stored = this.repo.tenantSocialCreds(tenantId);
    if (!stored) return { creds: {}, unreadable: false };
    const plain = decryptSecret(stored);
    return { creds: plain ? safeJson<SocialCreds>(plain, {}) : {}, unreadable: !plain };
  }

  /** Merges `patch` into the stored credentials (a network's empty fields keep their value) and drops the `clear`ed networks. */
  saveCredentials(tenantId: number, patch: Partial<Record<SocialNetwork, Record<string, string>>>, clear: SocialNetwork[] = []) {
    const { creds, unreadable } = this.credentials(tenantId);
    const next: Record<string, Record<string, unknown>> = unreadable ? {} : { ...(creds as Record<string, Record<string, unknown>>) };
    for (const n of clear) delete next[n];
    for (const n of SOCIAL_NETWORKS) {
      const fields = Object.fromEntries(Object.entries(patch[n] ?? {}).filter(([, v]) => v));
      if (!Object.keys(fields).length) continue;
      let prev = next[n] ?? {};
      // X: new OAuth 2.0 app keys replace old 1.0a keys, and tokens from another app can't be renewed by this one.
      if (n === "x" && (fields.clientId || fields.clientSecret)) {
        const p = prev as XCreds;
        const sameApp = !!p.clientId && (!fields.clientId || fields.clientId === p.clientId);
        if (!sameApp) prev = {};
      }
      next[n] = { ...prev, ...fields };
    }
    this.writeCreds(tenantId, next as SocialCreds);
  }

  private writeCreds(tenantId: number, creds: SocialCreds) {
    this.repo.setTenantSocialCreds(tenantId, Object.keys(creds).length ? encryptSecret(JSON.stringify(creds)) : null);
  }

  // ---- X OAuth 2.0 ------------------------------------------------------------

  /** What the admin shows about the X sign-in (never the tokens). */
  xStatus(tenantId: number) {
    const x = this.credentials(tenantId).creds.x;
    const mode = xAuthMode(x);
    return {
      mode,
      hasApp: !!(x?.clientId && x.clientSecret),
      connected: mode === "oauth1" || (mode === "oauth2" && !!(x?.refreshToken || x?.accessToken)),
      username: mode === "oauth2" ? (x?.username ?? null) : null,
    };
  }

  /** Starts "Connect X": returns the X page to send the person to. `redirectUri` must be registered in the X app. */
  beginXConnect(t: Tenant, userId: number, redirectUri: string): string {
    const x = this.credentials(t.id).creds.x;
    if (!x?.clientId || !x.clientSecret) throw new SocialError("Save the X Client ID and Client Secret first.");
    const now = Date.now();
    for (const [k, p] of this.pendingX) if (p.expires < now) this.pendingX.delete(k);
    const state = crypto.randomBytes(24).toString("base64url");
    const { verifier, challenge } = pkcePair();
    this.pendingX.set(state, { tenantId: t.id, userId, verifier, redirectUri, expires: now + CONNECT_TTL_MS });
    return xAuthorizeUrl(x.clientId, redirectUri, state, challenge);
  }

  /** The tenant a pending "Connect X" belongs to, or null when `state` is unknown or expired. */
  xConnectTenant(state: string): number | null {
    const p = this.pendingX.get(state);
    return p && p.expires >= Date.now() ? p.tenantId : null;
  }

  cancelXConnect(state: string) {
    this.pendingX.delete(state);
  }

  /**
   * Finishes "Connect X" when X sends the person back with `code` and `state`. Only the person who
   * started it can finish it. Returns the tenant id and the connected account's @handle.
   */
  async finishXConnect(state: string, code: string, userId: number): Promise<{ tenantId: number; username: string | null }> {
    const p = this.pendingX.get(state);
    if (!p || p.userId !== userId) throw new SocialError("This X sign-in link has expired or isn't yours. Click “Connect X account” again.", 400);
    this.pendingX.delete(state);
    if (p.expires < Date.now()) throw new SocialError("The X sign-in took too long. Click “Connect X account” again.", 400);
    const x = this.credentials(p.tenantId).creds.x;
    if (!x?.clientId || !x.clientSecret) throw new SocialError("The X Client ID and Client Secret were removed. Save them again.");
    const tokens = await exchangeXCode(this.fetch, x.clientId, x.clientSecret, code, p.verifier, p.redirectUri);
    const username = await xUsername(this.fetch, tokens.accessToken);
    const { creds } = this.credentials(p.tenantId);
    this.writeCreds(p.tenantId, { ...creds, x: { clientId: x.clientId, clientSecret: x.clientSecret, ...tokens, ...(username ? { username } : {}) } });
    return { tenantId: p.tenantId, username };
  }

  /** The tenant's credentials, with the X access token renewed (and saved) when it is about to expire. */
  private async freshCredentials(tenantId: number, network: SocialNetwork): Promise<SocialCreds> {
    const { creds } = this.credentials(tenantId);
    const x = creds.x;
    if (network !== "x" || xAuthMode(x) !== "oauth2" || !x) return creds;
    if (x.accessToken && (x.expiresAt ?? 0) > Date.now() + REFRESH_MARGIN_MS) return creds;
    if (!x.refreshToken) throw new Error("X's sign-in has expired. Connect the X account again in Social settings.");
    let tokens;
    try {
      tokens = await refreshXToken(this.fetch, x.clientId!, x.clientSecret!, x.refreshToken);
    } catch (e) {
      throw new Error(`Couldn't renew the X sign-in; connect the X account again in Social settings. ${e instanceof Error ? e.message : String(e)}`.slice(0, 400));
    }
    // Re-read before writing: other settings may have changed meanwhile. The old refresh token is now spent.
    const latest = this.credentials(tenantId).creds;
    const next = { ...latest, x: { ...latest.x, ...tokens } };
    this.writeCreds(tenantId, next);
    return next;
  }

  // ---- readiness ---------------------------------------------------------------

  static ids(t: Tenant): SocialIds {
    return { linkedinAuthor: t.settings.social.linkedinAuthor, facebookPageId: t.settings.social.facebookPageId };
  }

  /** The public root URL articles are linked under, or null when the site has no public address yet. */
  siteRoot(t: Tenant): string | null {
    const s = t.settings.social;
    let root = s.siteUrl;
    if (!root) {
      const id = t.settings.publish.netlifySiteId;
      root = (id && this.repo.lastSucceededDeploy(t.id, id)?.url) || "";
    }
    if (!root && t.domain) root = `https://${t.domain}`;
    if (!root && config.baseDomain) root = `https://${t.slug}.${config.baseDomain}`;
    return root ? root.replace(/\/+$/, "") : null;
  }

  articleUrl(t: Tenant, a: Pick<ArticleRow, "slug">) {
    const root = this.siteRoot(t);
    return root ? `${root}/a/${encodeURIComponent(a.slug)}` : null;
  }

  /** For each network: whether it's switched on, and why it can't post (null = ready). */
  networkStates(t: Tenant) {
    const { creds, unreadable } = this.credentials(t.id);
    return SOCIAL_NETWORKS.map((network) => ({
      network,
      enabled: t.settings.social.networks.includes(network),
      gap: unreadable ? "The stored credentials can't be read (APP_SECRET changed?). Enter them again." : networkGap(network, creds, SocialService.ids(t)),
    }));
  }

  // ---- automatic posting ---------------------------------------------------------

  /** Called on every public-site change: schedules a debounced automatic run when auto-posting is on. */
  schedule(tenantId: number) {
    const t = this.repo.tenantById(tenantId);
    const s = t?.settings.social;
    if (!t || !s?.auto || !s.autoSince || !s.networks.length) return;
    clearTimeout(this.timers.get(tenantId));
    const timer = setTimeout(() => {
      this.timers.delete(tenantId);
      if (this.autoQueued.has(tenantId)) return; // the queued run will pick this change up too
      this.autoQueued.add(tenantId);
      this.enqueue(tenantId, async () => {
        this.autoQueued.delete(tenantId);
        await this.runAuto(tenantId);
      });
    }, this.debounceMs);
    timer.unref?.();
    this.timers.set(tenantId, timer);
  }

  private async runAuto(tenantId: number) {
    await this.settle(tenantId);
    const t = this.repo.tenantById(tenantId); // settings may have changed while waiting
    if (!t || !t.settings.social.auto || !t.settings.social.autoSince) return;
    for (const state of this.networkStates(t)) {
      if (!state.enabled || state.gap) continue;
      for (const article of this.repo.articlesToShare(t.id, state.network, t.settings.social.autoSince)) {
        const url = this.articleUrl(t, article);
        if (!url) return;
        const id = this.repo.createSocialPost(t.id, { articleId: article.id, network: state.network, trigger: "auto", userId: null, text: "" });
        await this.send(t, article, state.network, url, id);
      }
    }
  }

  // ---- manual posting --------------------------------------------------------------

  /** Queues a post of a published article to each network now. Returns the post record ids. */
  requestPost(t: Tenant, userId: number | null, article: ArticleRow, networks: SocialNetwork[], text?: string): number[] {
    if (article.status !== "published") throw new SocialError("Only published articles can be shared.");
    const url = this.articleUrl(t, article);
    if (!url) throw new SocialError("Set the site's public URL first (Social → Site URL), or add a custom domain or static publishing.");
    const states = new Map(this.networkStates(t).map((s) => [s.network, s]));
    for (const n of networks) {
      const gap = states.get(n)?.gap;
      if (gap) throw new SocialError(gap);
    }
    const ids = networks.map((network) => {
      const id = this.repo.createSocialPost(t.id, { articleId: article.id, network, trigger: "manual", userId, text: "" });
      this.enqueue(t.id, async () => {
        const fresh = this.repo.tenantById(t.id) ?? t;
        await this.send(fresh, article, network, url, id, text);
      });
      return id;
    });
    return ids;
  }

  isBusy(tenantId: number) {
    return this.timers.has(tenantId) || this.queues.has(tenantId);
  }

  /** Resolves once nothing is scheduled or running (tests, graceful shutdown). */
  async idle() {
    while (this.timers.size || this.queues.size) {
      await Promise.all([...this.queues.values()]);
      if (this.timers.size) await new Promise((r) => setTimeout(r, Math.min(this.debounceMs, 50) + 1));
    }
  }

  private enqueue(tenantId: number, fn: () => Promise<void>) {
    const tail = (this.queues.get(tenantId) ?? Promise.resolve())
      .then(fn)
      .catch((e) => console.error("[social]", e))
      .finally(() => {
        if (this.queues.get(tenantId) === tail) this.queues.delete(tenantId);
      });
    this.queues.set(tenantId, tail);
  }

  /** The article's cover, when it is one of the site's own uploads that X accepts (≤ 5 MB). */
  private coverImage(t: Tenant, a: ArticleRow): PostImage | undefined {
    const prefix = `/media/${t.slug}/`;
    if (!a.image_url.startsWith(prefix)) return undefined;
    const file = a.image_url.slice(prefix.length);
    if (!MEDIA_FILE_RE.test(file)) return undefined;
    const m = this.repo.mediaData(t.id, file);
    return m && m.data.byteLength <= 5 * 1024 * 1024 ? { data: m.data, mime: m.mime } : undefined;
  }

  /** Posts one article to one network and records the outcome on the (already created) record `id`. */
  private async send(t: Tenant, article: ArticleRow, network: SocialNetwork, url: string, id: number, override?: string) {
    let text = "";
    try {
      const gap = networkGap(network, this.credentials(t.id).creds, SocialService.ids(t));
      if (gap) throw new Error(gap);
      const creds = await this.freshCredentials(t.id, network);
      const tags = safeJson<string[]>(article.tags, []);
      let image: PostImage | undefined;
      if (network === "x" && !override) {
        const copy = await this.compose(t, article.id, 210);
        text = composeXPost({ title: article.title, tags }, url, copy);
      } else {
        text = composePost(network, { title: article.title, summary: article.summary, tags }, url, override);
      }
      if (network === "x") image = this.coverImage(t, article);
      const res = await this.poster(network, creds, SocialService.ids(t), { text, url, image, title: article.title, description: article.summary || article.seo_description });
      this.repo.finishSocialPost(t.id, id, { status: "posted", text, postId: res.id, url: res.url, error: res.note ?? null });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.repo.finishSocialPost(t.id, id, { status: "failed", text, error: msg.slice(0, 500) });
    }
  }
}
