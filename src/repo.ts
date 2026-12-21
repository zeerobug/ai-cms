import crypto from "node:crypto";
import { BlocksSchema, slugify, type Block } from "./content/blocks.js";
import type { ImageType } from "./content/media.js";
import type { SeoFields } from "./content/seo.js";
import { all, one, run, type DB } from "./db.js";
import { parseSettings, type Role, type SocialNetwork, type TenantSettings } from "./tenancy.js";
import { DEFAULT_THEME, normalizeTheme, PRESETS, type ThemeSpec } from "./themes/spec.js";
import type { ArticleView } from "./themes/render.js";

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export interface TenantRow {
  id: number;
  slug: string;
  name: string;
  tagline: string;
  domain: string | null;
  settings: string;
  active_theme_id: number | null;
  /** Encrypted per-tenant LLM API key (see util/secrets.ts). Never leaves the repo/AI service. */
  ai_api_key: string | null;
  /** Encrypted hosting-provider token for static publishing. Never leaves the repo/publish service. */
  publish_token: string | null;
  /** Encrypted JSON of social network credentials. Never leaves the repo/social service. */
  social_creds: string | null;
  /** The user whose plan covers this site (null = not billed). */
  billing_user_id: number | null;
}
export interface Tenant extends Omit<TenantRow, "settings" | "ai_api_key" | "publish_token" | "social_creds"> {
  settings: TenantSettings;
  /** Whether the tenant has its own LLM API key stored. */
  hasAiKey: boolean;
  /** Whether the tenant has a hosting-provider token stored for static publishing. */
  hasPublishToken: boolean;
}
export interface BillingAccountRow {
  user_id: number;
  plan: string;
  interval: string | null;
  status: string;
  trial_ends_at: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  period_end: string | null;
  cancel_at: string | null;
  updated_at: string;
}
export interface UserRow {
  id: number;
  email: string;
  name: string;
  password_hash: string;
  is_superadmin: number;
}
export interface ArticleRow {
  id: number;
  tenant_id: number;
  slug: string;
  title: string;
  summary: string;
  seo_description: string;
  /** Title tag for search results ('' = the article title). */
  seo_title: string;
  blocks: string;
  tags: string;
  status: "draft" | "review" | "published";
  source: "human" | "ai";
  ai_prompt: string | null;
  theme_id: number | null;
  author_id: number | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
  /** Cover image URL ('' = none) and alt text. */
  image_url: string;
  image_alt: string;
}
export interface ThemeRow {
  id: number;
  tenant_id: number;
  name: string;
  spec: string;
  source: "preset" | "manual" | "ai";
  prompt: string | null;
  created_at: string;
}
export interface JobRow {
  id: number;
  tenant_id: number;
  user_id: number | null;
  kind: "article" | "theme" | "seo";
  input: string;
  status: "queued" | "running" | "succeeded" | "failed";
  result: string | null;
  error: string | null;
  usage: string | null;
  created_at: string;
  finished_at: string | null;
}

/** A media row without its bytes. */
export interface MediaRow {
  id: number;
  tenant_id: number;
  file: string;
  mime: string;
  size: number;
  alt: string;
  source: "upload" | "ai";
  prompt: string | null;
  created_at: string;
}
const MEDIA_COLS = "id, tenant_id, file, mime, size, alt, source, prompt, created_at";

/** One static export pushed to a hosting provider. */
export interface DeployRow {
  id: number;
  tenant_id: number;
  user_id: number | null;
  target: "netlify";
  trigger: "auto" | "manual";
  status: "running" | "succeeded" | "failed" | "skipped";
  site_id: string;
  deploy_id: string | null;
  url: string | null;
  files: number;
  uploaded: number;
  /** Fingerprint of the exported file set (to skip deploys that would change nothing). */
  hash: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

/** One attempt to share an article on a social network. */
export interface SocialPostRow {
  id: number;
  tenant_id: number;
  article_id: number;
  network: SocialNetwork;
  trigger: "auto" | "manual";
  user_id: number | null;
  status: "posting" | "posted" | "failed";
  text: string;
  post_id: string | null;
  url: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface CalendarRow {
  id: number;
  tenant_id: number;
  user_id: number | null;
  name: string;
  notify_email: string;
  cover_image: number;
  notified_at: string | null;
  mail_attempts: number;
  mail_retry_at: string | null;
  mail_error: string | null;
  created_at: string;
}

export interface CalendarEntryRow {
  id: number;
  tenant_id: number;
  calendar_id: number;
  subject: string;
  instructions: string;
  /** UTC, 'YYYY-MM-DD HH:MM:SS' (like every timestamp here). */
  publish_at: string;
  /** 1 when a recurring prompt created it. */
  recurring: number;
  status: "scheduled" | "writing" | "written" | "failed";
  job_id: number | null;
  article_id: number | null;
  error: string | null;
  published_at: string | null;
  notified_at: string | null;
  mail_attempts: number;
  mail_retry_at: string | null;
  mail_error: string | null;
  created_at: string;
}

export interface CalendarRecurrenceRow {
  id: number;
  tenant_id: number;
  calendar_id: number;
  prompt: string;
  instructions: string;
  every_days: number;
  next_at: string;
  created_at: string;
}

/** Something the site has already written about (`subject` is '' for articles a person wrote). */
export interface CoveredSubject {
  subject: string;
  title: string;
}

/** Cover image of an article. */
export interface ArticleImage {
  url: string;
  alt: string;
}

export class Repo {
  constructor(public db: DB) {}

  // ---- change notifications ------------------------------------------------

  private listeners: ((tenantId: number) => void)[] = [];
  /**
   * Called after any write that may change a tenant's public site (articles, themes, site
   * settings, media). Used to republish static exports; drafts trigger it too, so listeners
   * must tolerate no-op changes.
   */
  onSiteChange(fn: (tenantId: number) => void) {
    this.listeners.push(fn);
  }
  private changed(tenantId: number) {
    for (const fn of this.listeners) {
      try {
        fn(tenantId);
      } catch (e) {
        console.error("[repo] site change listener failed", e);
      }
    }
  }

  // ---- tenants -------------------------------------------------------------

  private hydrate(row: TenantRow | undefined): Tenant | undefined {
    if (!row) return undefined;
    const { ai_api_key, publish_token, social_creds, settings, ...rest } = row;
    return { ...rest, settings: parseSettings(settings), hasAiKey: !!ai_api_key, hasPublishToken: !!publish_token };
  }
  tenantBySlug(slug: string) {
    return this.hydrate(one<TenantRow>(this.db, "SELECT * FROM tenants WHERE slug = ?", slug));
  }
  tenantByDomain(domain: string) {
    return this.hydrate(one<TenantRow>(this.db, "SELECT * FROM tenants WHERE domain = ?", domain.toLowerCase()));
  }
  tenantById(id: number) {
    return this.hydrate(one<TenantRow>(this.db, "SELECT * FROM tenants WHERE id = ?", id));
  }

  /** @param input.billingUserId the user whose plan covers the site (omit for sites that aren't billed). */
  createTenant(input: { slug: string; name: string; tagline?: string; ownerId?: number; billingUserId?: number }): Tenant {
    const slug = slugify(input.slug);
    const r = run(
      this.db,
      "INSERT INTO tenants (slug, name, tagline, billing_user_id) VALUES (?, ?, ?, ?)",
      slug,
      input.name,
      input.tagline ?? "",
      input.billingUserId ?? null,
    );
    const tenantId = Number(r.lastInsertRowid);
    // Seed every tenant with the preset themes; first preset is active.
    let first: number | null = null;
    for (const p of PRESETS) {
      const id = this.createTheme(tenantId, p, "preset");
      first ??= id;
    }
    run(this.db, "UPDATE tenants SET active_theme_id = ? WHERE id = ?", first, tenantId);
    if (input.ownerId) this.setMembership(input.ownerId, tenantId, "owner");
    return this.tenantById(tenantId)!;
  }

  updateTenantSettings(id: number, settings: TenantSettings) {
    run(this.db, "UPDATE tenants SET settings = ? WHERE id = ?", JSON.stringify(settings), id);
    this.changed(id);
  }

  updateTenant(id: number, patch: { name: string; tagline: string; domain: string | null; settings: TenantSettings }) {
    run(
      this.db,
      "UPDATE tenants SET name = ?, tagline = ?, domain = ?, settings = ? WHERE id = ?",
      patch.name,
      patch.tagline,
      patch.domain ? patch.domain.toLowerCase() : null,
      JSON.stringify(patch.settings),
      id,
    );
    this.changed(id);
  }

  /** Encrypted API key for the tenant's LLM provider, or null. */
  tenantAiKey(tenantId: number): string | null {
    return one<{ ai_api_key: string | null }>(this.db, "SELECT ai_api_key FROM tenants WHERE id = ?", tenantId)?.ai_api_key ?? null;
  }
  setTenantAiKey(tenantId: number, encrypted: string | null) {
    run(this.db, "UPDATE tenants SET ai_api_key = ? WHERE id = ?", encrypted, tenantId);
  }

  /** Encrypted hosting-provider token for static publishing, or null. */
  tenantPublishToken(tenantId: number): string | null {
    return one<{ publish_token: string | null }>(this.db, "SELECT publish_token FROM tenants WHERE id = ?", tenantId)?.publish_token ?? null;
  }
  setTenantPublishToken(tenantId: number, encrypted: string | null) {
    run(this.db, "UPDATE tenants SET publish_token = ? WHERE id = ?", encrypted, tenantId);
  }

  /** Encrypted JSON of the tenant's social network credentials, or null. */
  tenantSocialCreds(tenantId: number): string | null {
    return one<{ social_creds: string | null }>(this.db, "SELECT social_creds FROM tenants WHERE id = ?", tenantId)?.social_creds ?? null;
  }
  setTenantSocialCreds(tenantId: number, encrypted: string | null) {
    run(this.db, "UPDATE tenants SET social_creds = ? WHERE id = ?", encrypted, tenantId);
  }

  // ---- billing -------------------------------------------------------------

  billingAccount(userId: number) {
    return one<BillingAccountRow>(this.db, "SELECT * FROM billing_accounts WHERE user_id = ?", userId);
  }
  billingAccountByCustomer(customerId: string) {
    return one<BillingAccountRow>(this.db, "SELECT * FROM billing_accounts WHERE stripe_customer_id = ?", customerId);
  }
  startTrial(userId: number, plan: string, endsAt: string) {
    run(
      this.db,
      "INSERT INTO billing_accounts (user_id, plan, status, trial_ends_at) VALUES (?, ?, 'trial', ?) ON CONFLICT(user_id) DO NOTHING",
      userId,
      plan,
      endsAt,
    );
  }
  setStripeCustomer(userId: number, customerId: string) {
    run(
      this.db,
      "INSERT INTO billing_accounts (user_id, plan, status, stripe_customer_id) VALUES (?, 'growth', 'expired', ?) ON CONFLICT(user_id) DO UPDATE SET stripe_customer_id = excluded.stripe_customer_id, updated_at = datetime('now')",
      userId,
      customerId,
    );
  }
  /** Stores the state of the account's Stripe subscription (from a webhook). */
  saveSubscription(userId: number, s: { plan: string; interval: string; status: string; customerId: string; subscriptionId: string; periodEnd: string | null; cancelAt: string | null }) {
    run(
      this.db,
      `INSERT INTO billing_accounts (user_id, plan, interval, status, stripe_customer_id, stripe_subscription_id, period_end, cancel_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET plan = excluded.plan, interval = excluded.interval, status = excluded.status,
         stripe_customer_id = excluded.stripe_customer_id, stripe_subscription_id = excluded.stripe_subscription_id,
         period_end = excluded.period_end, cancel_at = excluded.cancel_at, updated_at = datetime('now')`,
      userId,
      s.plan,
      s.interval,
      s.status,
      s.customerId,
      s.subscriptionId,
      s.periodEnd,
      s.cancelAt,
    );
  }
  /** Records a webhook event; false if it was already handled. */
  recordBillingEvent(id: string, type: string) {
    return run(this.db, "INSERT INTO billing_events (id, type) VALUES (?, ?) ON CONFLICT(id) DO NOTHING", id, type).changes > 0;
  }
  forgetBillingEvent(id: string) {
    run(this.db, "DELETE FROM billing_events WHERE id = ?", id);
  }
  billedSites(userId: number) {
    return all<{ id: number; slug: string; name: string }>(this.db, "SELECT id, slug, name FROM tenants WHERE billing_user_id = ? ORDER BY name", userId);
  }
  /** AI usage this calendar month across every site a user pays for. */
  billedUsageThisMonth(userId: number) {
    const sites = "SELECT id FROM tenants WHERE billing_user_id = ?";
    const jobs = (kind: string) =>
      one<{ n: number }>(
        this.db,
        `SELECT COUNT(*) AS n FROM ai_jobs WHERE tenant_id IN (${sites}) AND kind = ? AND status != 'failed' AND created_at >= datetime('now', 'start of month')`,
        userId,
        kind,
      )?.n ?? 0;
    const images =
      one<{ n: number }>(
        this.db,
        `SELECT COUNT(*) AS n FROM media WHERE tenant_id IN (${sites}) AND source = 'ai' AND created_at >= datetime('now', 'start of month')`,
        userId,
      )?.n ?? 0;
    return { articles: jobs("article"), images, seo: jobs("seo") };
  }
  /** AI articles (not failed) across a user's billed sites since a time ('YYYY-MM-DD HH:MM:SS'). */
  billedArticlesSince(userId: number, since: string) {
    return (
      one<{ n: number }>(
        this.db,
        "SELECT COUNT(*) AS n FROM ai_jobs WHERE tenant_id IN (SELECT id FROM tenants WHERE billing_user_id = ?) AND kind = 'article' AND status != 'failed' AND created_at >= ?",
        userId,
        since,
      )?.n ?? 0
    );
  }
  memberCount(tenantId: number) {
    return one<{ n: number }>(this.db, "SELECT COUNT(*) AS n FROM memberships WHERE tenant_id = ?", tenantId)?.n ?? 0;
  }

  tenantsForUser(userId: number) {
    return all<Omit<TenantRow, "ai_api_key" | "publish_token" | "social_creds"> & { role: Role }>(
      this.db,
      "SELECT t.id, t.slug, t.name, t.tagline, t.domain, t.settings, t.active_theme_id, t.billing_user_id, m.role FROM tenants t JOIN memberships m ON m.tenant_id = t.id WHERE m.user_id = ? ORDER BY t.name",
      userId,
    );
  }

  // ---- users & memberships -------------------------------------------------

  userByEmail(email: string) {
    return one<UserRow>(this.db, "SELECT * FROM users WHERE email = ?", email.toLowerCase().trim());
  }
  userById(id: number) {
    return one<UserRow>(this.db, "SELECT * FROM users WHERE id = ?", id);
  }
  /** Stores a new password and signs the user out everywhere except the session `keepSid`. */
  changePassword(userId: number, passwordHash: string, keepSid: string) {
    run(this.db, "UPDATE users SET password_hash = ? WHERE id = ?", passwordHash, userId);
    run(this.db, "DELETE FROM sessions WHERE user_id = ? AND id <> ?", userId, keepSid);
  }

  createUser(email: string, name: string, passwordHash: string, superadmin = false) {
    const r = run(
      this.db,
      "INSERT INTO users (email, name, password_hash, is_superadmin) VALUES (?, ?, ?, ?)",
      email.toLowerCase().trim(),
      name,
      passwordHash,
      superadmin ? 1 : 0,
    );
    return Number(r.lastInsertRowid);
  }
  roleFor(userId: number, tenantId: number): Role | null {
    const m = one<{ role: Role }>(this.db, "SELECT role FROM memberships WHERE user_id = ? AND tenant_id = ?", userId, tenantId);
    if (m) return m.role;
    const u = this.userById(userId);
    return u?.is_superadmin ? "owner" : null;
  }
  setMembership(userId: number, tenantId: number, role: Role) {
    run(
      this.db,
      "INSERT INTO memberships (user_id, tenant_id, role) VALUES (?, ?, ?) ON CONFLICT(user_id, tenant_id) DO UPDATE SET role = excluded.role",
      userId,
      tenantId,
      role,
    );
  }
  removeMembership(userId: number, tenantId: number) {
    run(this.db, "DELETE FROM memberships WHERE user_id = ? AND tenant_id = ?", userId, tenantId);
  }
  members(tenantId: number) {
    return all<{ id: number; email: string; name: string; role: Role }>(
      this.db,
      "SELECT u.id, u.email, u.name, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.tenant_id = ? ORDER BY u.email",
      tenantId,
    );
  }

  // ---- sessions ------------------------------------------------------------

  createSession(userId: number, days = 14) {
    const id = crypto.randomBytes(32).toString("base64url");
    run(this.db, "INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, datetime('now', ?))", id, userId, `+${days} days`);
    return id;
  }
  sessionUser(id: string) {
    return one<UserRow>(
      this.db,
      "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > datetime('now')",
      id,
    );
  }
  deleteSession(id: string) {
    run(this.db, "DELETE FROM sessions WHERE id = ?", id);
  }

  // ---- API tokens ----------------------------------------------------------

  createApiToken(tenantId: number, name: string, role: Role) {
    const token = "cms_" + crypto.randomBytes(24).toString("base64url");
    run(this.db, "INSERT INTO api_tokens (tenant_id, name, token_hash, role) VALUES (?, ?, ?, ?)", tenantId, name, sha256(token), role);
    return token;
  }
  apiToken(token: string) {
    return one<{ id: number; tenant_id: number; name: string; role: Role }>(
      this.db,
      "SELECT id, tenant_id, name, role FROM api_tokens WHERE token_hash = ?",
      sha256(token),
    );
  }
  apiTokens(tenantId: number) {
    return all<{ id: number; name: string; role: Role; created_at: string }>(
      this.db,
      "SELECT id, name, role, created_at FROM api_tokens WHERE tenant_id = ? ORDER BY id DESC",
      tenantId,
    );
  }
  deleteApiToken(tenantId: number, id: number) {
    run(this.db, "DELETE FROM api_tokens WHERE tenant_id = ? AND id = ?", tenantId, id);
  }

  // ---- themes --------------------------------------------------------------

  createTheme(tenantId: number, spec: ThemeSpec, source: ThemeRow["source"], prompt?: string) {
    const r = run(
      this.db,
      "INSERT INTO themes (tenant_id, name, spec, source, prompt) VALUES (?, ?, ?, ?, ?)",
      tenantId,
      spec.name,
      JSON.stringify(spec),
      source,
      prompt ?? null,
    );
    return Number(r.lastInsertRowid);
  }
  updateTheme(tenantId: number, id: number, spec: ThemeSpec) {
    run(this.db, "UPDATE themes SET name = ?, spec = ? WHERE tenant_id = ? AND id = ?", spec.name, JSON.stringify(spec), tenantId, id);
    this.changed(tenantId);
  }
  theme(tenantId: number, id: number) {
    return one<ThemeRow>(this.db, "SELECT * FROM themes WHERE tenant_id = ? AND id = ?", tenantId, id);
  }
  themes(tenantId: number) {
    return all<ThemeRow>(this.db, "SELECT * FROM themes WHERE tenant_id = ? ORDER BY id DESC", tenantId);
  }
  deleteTheme(tenantId: number, id: number) {
    run(this.db, "DELETE FROM themes WHERE tenant_id = ? AND id = ?", tenantId, id);
  }
  activateTheme(tenantId: number, id: number) {
    run(this.db, "UPDATE tenants SET active_theme_id = ? WHERE id = ?", id, tenantId);
    this.changed(tenantId);
  }
  themeSpec(row: ThemeRow | undefined): ThemeSpec {
    if (!row) return DEFAULT_THEME;
    try {
      return normalizeTheme(JSON.parse(row.spec), DEFAULT_THEME);
    } catch {
      return DEFAULT_THEME;
    }
  }
  activeTheme(t: Tenant): ThemeSpec {
    return this.themeSpec(t.active_theme_id ? this.theme(t.id, t.active_theme_id) : undefined);
  }

  // ---- articles ------------------------------------------------------------

  uniqueSlug(tenantId: number, base: string, exceptId?: number) {
    const root = slugify(base);
    let slug = root;
    for (let n = 2; ; n++) {
      const hit = one<{ id: number }>(this.db, "SELECT id FROM articles WHERE tenant_id = ? AND slug = ?", tenantId, slug);
      if (!hit || hit.id === exceptId) return slug;
      slug = `${root}-${n}`;
    }
  }

  createArticle(
    tenantId: number,
    a: {
      title: string;
      slug?: string;
      summary?: string;
      seoTitle?: string;
      seoDescription?: string;
      blocks: Block[];
      tags?: string[];
      status: ArticleRow["status"];
      source: ArticleRow["source"];
      aiPrompt?: string;
      themeId?: number | null;
      authorId?: number | null;
      image?: ArticleImage | null;
    },
  ) {
    const slug = this.uniqueSlug(tenantId, a.slug || a.title);
    const r = run(
      this.db,
      `INSERT INTO articles (tenant_id, slug, title, summary, seo_title, seo_description, blocks, tags, status, source, ai_prompt, theme_id, author_id, image_url, image_alt, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${a.status === "published" ? "datetime('now')" : "NULL"})`,
      tenantId,
      slug,
      a.title,
      a.summary ?? "",
      a.seoTitle ?? "",
      a.seoDescription ?? "",
      JSON.stringify(a.blocks),
      JSON.stringify(normalizeTags(a.tags ?? [])),
      a.status,
      a.source,
      a.aiPrompt ?? null,
      a.themeId ?? null,
      a.authorId ?? null,
      a.image?.url ?? "",
      a.image?.alt ?? "",
    );
    this.changed(tenantId);
    return Number(r.lastInsertRowid);
  }

  updateArticle(
    tenantId: number,
    id: number,
    a: {
      title: string;
      slug: string;
      summary: string;
      seoTitle: string;
      seoDescription: string;
      blocks: Block[];
      tags: string[];
      status: ArticleRow["status"];
      themeId: number | null;
      image: ArticleImage | null;
    },
  ) {
    const slug = this.uniqueSlug(tenantId, a.slug || a.title, id);
    run(
      this.db,
      `UPDATE articles SET title = ?, slug = ?, summary = ?, seo_title = ?, seo_description = ?, blocks = ?, tags = ?, status = ?, theme_id = ?, image_url = ?, image_alt = ?,
         published_at = CASE WHEN ? = 'published' THEN COALESCE(published_at, datetime('now')) ELSE NULL END,
         updated_at = datetime('now')
       WHERE tenant_id = ? AND id = ?`,
      a.title,
      slug,
      a.summary,
      a.seoTitle,
      a.seoDescription,
      JSON.stringify(a.blocks),
      JSON.stringify(normalizeTags(a.tags)),
      a.status,
      a.themeId,
      a.image?.url ?? "",
      a.image?.alt ?? "",
      a.status,
      tenantId,
      id,
    );
    this.changed(tenantId);
  }

  /** Updates only the SEO metadata of an article (alt text lives in the blocks and the cover). */
  updateArticleSeo(
    tenantId: number,
    id: number,
    p: { seoTitle: string; seoDescription: string; tags: string[]; slug: string; imageAlt: string; blocks: Block[] },
  ) {
    const slug = this.uniqueSlug(tenantId, p.slug, id);
    run(
      this.db,
      `UPDATE articles SET seo_title = ?, seo_description = ?, tags = ?, slug = ?, image_alt = ?, blocks = ?, updated_at = datetime('now')
       WHERE tenant_id = ? AND id = ?`,
      p.seoTitle,
      p.seoDescription,
      JSON.stringify(normalizeTags(p.tags)),
      slug,
      p.imageAlt,
      JSON.stringify(p.blocks),
      tenantId,
      id,
    );
    this.changed(tenantId);
  }

  /** The SEO-relevant fields of an article (see content/seo.ts). */
  seoFields(row: ArticleRow): SeoFields {
    const v = this.toView(row);
    return {
      status: row.status,
      slug: row.slug,
      seoTitle: row.seo_title,
      seoDescription: row.seo_description,
      tags: v.tags,
      imageUrl: row.image_url,
      imageAlt: row.image_alt,
      blocks: v.blocks,
    };
  }

  /** Every tag used by published articles (for the sitemap). */
  publishedTags(tenantId: number) {
    return all<{ value: string }>(
      this.db,
      "SELECT DISTINCT j.value FROM articles a, json_each(a.tags) j WHERE a.tenant_id = ? AND a.status = 'published' ORDER BY j.value",
      tenantId,
    ).map((r) => r.value);
  }

  setArticleStatus(tenantId: number, id: number, status: ArticleRow["status"]) {
    run(
      this.db,
      `UPDATE articles SET status = ?, published_at = CASE WHEN ? = 'published' THEN COALESCE(published_at, datetime('now')) ELSE NULL END,
       updated_at = datetime('now') WHERE tenant_id = ? AND id = ?`,
      status,
      status,
      tenantId,
      id,
    );
    this.changed(tenantId);
  }
  deleteArticle(tenantId: number, id: number) {
    run(this.db, "DELETE FROM articles WHERE tenant_id = ? AND id = ?", tenantId, id);
    this.changed(tenantId);
  }
  article(tenantId: number, id: number) {
    return one<ArticleRow>(this.db, "SELECT * FROM articles WHERE tenant_id = ? AND id = ?", tenantId, id);
  }
  publishedArticle(tenantId: number, slug: string) {
    return one<ArticleRow>(this.db, "SELECT * FROM articles WHERE tenant_id = ? AND slug = ? AND status = 'published'", tenantId, slug);
  }
  articles(tenantId: number, opts: { status?: ArticleRow["status"]; tag?: string; limit?: number } = {}) {
    const where = ["tenant_id = ?"];
    const params: (string | number)[] = [tenantId];
    if (opts.status) {
      where.push("status = ?");
      params.push(opts.status);
    }
    if (opts.tag) {
      where.push("EXISTS (SELECT 1 FROM json_each(articles.tags) WHERE value = ?)");
      params.push(opts.tag);
    }
    params.push(opts.limit ?? 200);
    return all<ArticleRow>(
      this.db,
      `SELECT * FROM articles WHERE ${where.join(" AND ")} ORDER BY COALESCE(published_at, updated_at) DESC, id DESC LIMIT ?`,
      ...params,
    );
  }
  aiArticlesThisMonth(tenantId: number) {
    return (
      one<{ n: number }>(
        this.db,
        "SELECT COUNT(*) AS n FROM ai_jobs WHERE tenant_id = ? AND kind = 'article' AND status != 'failed' AND created_at >= datetime('now', 'start of month')",
        tenantId,
      )?.n ?? 0
    );
  }

  toView(row: ArticleRow): ArticleView {
    let blocks: Block[] = [];
    try {
      const parsed = BlocksSchema.safeParse(JSON.parse(row.blocks));
      if (parsed.success) blocks = parsed.data;
    } catch {
      /* corrupt row: render empty */
    }
    return {
      slug: row.slug,
      title: row.title,
      summary: row.summary,
      seoTitle: row.seo_title,
      seoDescription: row.seo_description,
      blocks,
      tags: safeJson<string[]>(row.tags, []),
      publishedAt: row.published_at,
      updatedAt: row.updated_at,
      source: row.source,
      image: row.image_url ? { url: row.image_url, alt: row.image_alt } : null,
    };
  }

  // ---- media ---------------------------------------------------------------

  createMedia(
    tenantId: number,
    m: { data: Uint8Array; type: ImageType; alt: string; source: MediaRow["source"]; prompt?: string | null; userId?: number | null },
  ): MediaRow {
    const file = `${crypto.randomBytes(12).toString("base64url")}.${m.type.ext}`;
    const r = run(
      this.db,
      "INSERT INTO media (tenant_id, file, mime, size, data, alt, source, prompt, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      tenantId,
      file,
      m.type.mime,
      m.data.byteLength,
      m.data,
      m.alt.slice(0, 300),
      m.source,
      m.prompt ?? null,
      m.userId ?? null,
    );
    return this.media(tenantId, Number(r.lastInsertRowid))!;
  }
  media(tenantId: number, id: number) {
    return one<MediaRow>(this.db, `SELECT ${MEDIA_COLS} FROM media WHERE tenant_id = ? AND id = ?`, tenantId, id);
  }
  mediaList(tenantId: number, limit = 60) {
    return all<MediaRow>(this.db, `SELECT ${MEDIA_COLS} FROM media WHERE tenant_id = ? ORDER BY id DESC LIMIT ?`, tenantId, limit);
  }
  /** Bytes of a media file, looked up by its public URL parts (tenant slug + file). */
  mediaFile(tenantSlug: string, file: string) {
    return one<{ mime: string; data: Uint8Array }>(
      this.db,
      "SELECT m.mime, m.data FROM media m JOIN tenants t ON t.id = m.tenant_id WHERE t.slug = ? AND m.file = ?",
      tenantSlug,
      file,
    );
  }
  deleteMedia(tenantId: number, id: number) {
    run(this.db, "DELETE FROM media WHERE tenant_id = ? AND id = ?", tenantId, id);
    this.changed(tenantId);
  }
  /** Bytes of one of the tenant's media files (for static exports). */
  mediaData(tenantId: number, file: string) {
    return one<{ mime: string; data: Uint8Array }>(this.db, "SELECT mime, data FROM media WHERE tenant_id = ? AND file = ?", tenantId, file);
  }
  /** AI-generated image prompt for one of the tenant's media files, used as context for alt text. */
  mediaPrompt(tenantId: number, file: string) {
    return one<{ prompt: string | null }>(this.db, "SELECT prompt FROM media WHERE tenant_id = ? AND file = ?", tenantId, file)?.prompt ?? null;
  }
  aiImagesThisMonth(tenantId: number) {
    return (
      one<{ n: number }>(
        this.db,
        "SELECT COUNT(*) AS n FROM media WHERE tenant_id = ? AND source = 'ai' AND created_at >= datetime('now', 'start of month')",
        tenantId,
      )?.n ?? 0
    );
  }

  // ---- AI jobs -------------------------------------------------------------

  createJob(tenantId: number, userId: number | null, kind: JobRow["kind"], input: unknown) {
    const r = run(this.db, "INSERT INTO ai_jobs (tenant_id, user_id, kind, input) VALUES (?, ?, ?, ?)", tenantId, userId, kind, JSON.stringify(input));
    return Number(r.lastInsertRowid);
  }
  job(tenantId: number, id: number) {
    return one<JobRow>(this.db, "SELECT * FROM ai_jobs WHERE tenant_id = ? AND id = ?", tenantId, id);
  }
  jobs(tenantId: number, limit = 20) {
    return all<JobRow>(this.db, "SELECT * FROM ai_jobs WHERE tenant_id = ? ORDER BY id DESC LIMIT ?", tenantId, limit);
  }
  aiJobsThisMonth(tenantId: number, kind: JobRow["kind"]) {
    return (
      one<{ n: number }>(
        this.db,
        "SELECT COUNT(*) AS n FROM ai_jobs WHERE tenant_id = ? AND kind = ? AND status != 'failed' AND created_at >= datetime('now', 'start of month')",
        tenantId,
        kind,
      )?.n ?? 0
    );
  }
  /** Whether an SEO job for this article (or a bulk run) is queued or running. */
  seoJobPending(tenantId: number, articleId: number) {
    return !!one(
      this.db,
      `SELECT 1 FROM ai_jobs WHERE tenant_id = ? AND kind = 'seo' AND status IN ('queued','running')
         AND (json_extract(input, '$.articleId') = ? OR json_extract(input, '$.target') = 'articles')`,
      tenantId,
      articleId,
    );
  }
  setJobRunning(id: number) {
    run(this.db, "UPDATE ai_jobs SET status = 'running' WHERE id = ?", id);
  }
  finishJob(id: number, ok: boolean, payload: { result?: unknown; error?: string; usage?: unknown }) {
    run(
      this.db,
      "UPDATE ai_jobs SET status = ?, result = ?, error = ?, usage = ?, finished_at = datetime('now') WHERE id = ?",
      ok ? "succeeded" : "failed",
      payload.result === undefined ? null : JSON.stringify(payload.result),
      payload.error ?? null,
      payload.usage === undefined ? null : JSON.stringify(payload.usage),
      id,
    );
  }

  // ---- publication calendars -------------------------------------------------

  createCalendar(tenantId: number, c: { userId: number; name: string; notifyEmail: string; coverImage: boolean }) {
    const r = run(
      this.db,
      "INSERT INTO calendars (tenant_id, user_id, name, notify_email, cover_image) VALUES (?, ?, ?, ?, ?)",
      tenantId,
      c.userId,
      c.name,
      c.notifyEmail,
      c.coverImage ? 1 : 0,
    );
    return Number(r.lastInsertRowid);
  }
  /** `userId` takes over the calendar: its articles are written with that person's permissions. */
  updateCalendar(tenantId: number, id: number, c: { userId: number; name: string; notifyEmail: string; coverImage: boolean }) {
    run(
      this.db,
      "UPDATE calendars SET user_id = ?, name = ?, notify_email = ?, cover_image = ? WHERE tenant_id = ? AND id = ?",
      c.userId,
      c.name,
      c.notifyEmail,
      c.coverImage ? 1 : 0,
      tenantId,
      id,
    );
  }
  calendar(tenantId: number, id: number) {
    return one<CalendarRow>(this.db, "SELECT * FROM calendars WHERE tenant_id = ? AND id = ?", tenantId, id);
  }
  calendars(tenantId: number) {
    return all<CalendarRow>(this.db, "SELECT * FROM calendars WHERE tenant_id = ? ORDER BY id DESC", tenantId);
  }
  deleteCalendar(tenantId: number, id: number) {
    run(this.db, "DELETE FROM calendars WHERE tenant_id = ? AND id = ?", tenantId, id);
  }
  calendarEntries(tenantId: number, calendarId: number) {
    return all<CalendarEntryRow>(
      this.db,
      "SELECT * FROM calendar_entries WHERE tenant_id = ? AND calendar_id = ? ORDER BY publish_at, id",
      tenantId,
      calendarId,
    );
  }
  calendarEntry(tenantId: number, id: number) {
    return one<CalendarEntryRow>(this.db, "SELECT * FROM calendar_entries WHERE tenant_id = ? AND id = ?", tenantId, id);
  }
  // ---- AI memory -------------------------------------------------------------

  remember(tenantId: number, m: { articleId: number; subject: string; title: string }) {
    run(this.db, "INSERT INTO ai_memory (tenant_id, article_id, subject, title) VALUES (?, ?, ?, ?)", tenantId, m.articleId, m.subject, m.title);
  }
  /** Newest first: what the AI remembers writing, plus every other article on the site (any status). */
  coveredSubjects(tenantId: number, limit = 500) {
    return all<CoveredSubject>(
      this.db,
      `SELECT subject, title FROM (
         SELECT subject, title, created_at FROM ai_memory WHERE tenant_id = ?
         UNION ALL
         SELECT '', title, created_at FROM articles a WHERE a.tenant_id = ?
           AND NOT EXISTS (SELECT 1 FROM ai_memory m WHERE m.article_id = a.id)
       ) ORDER BY created_at DESC LIMIT ?`,
      tenantId,
      tenantId,
      limit,
    );
  }

  // ---- recurring prompts -----------------------------------------------------

  calendarRecurrences(tenantId: number, calendarId: number) {
    return all<CalendarRecurrenceRow>(
      this.db,
      "SELECT * FROM calendar_recurrences WHERE tenant_id = ? AND calendar_id = ? ORDER BY id",
      tenantId,
      calendarId,
    );
  }
  calendarRecurrence(tenantId: number, id: number) {
    return one<CalendarRecurrenceRow>(this.db, "SELECT * FROM calendar_recurrences WHERE tenant_id = ? AND id = ?", tenantId, id);
  }
  /** Like adding an entry, this reopens a finished series. */
  createCalendarRecurrence(tenantId: number, calendarId: number, r: { prompt: string; instructions: string; everyDays: number; nextAt: string }) {
    const res = run(
      this.db,
      `INSERT INTO calendar_recurrences (tenant_id, calendar_id, prompt, instructions, every_days, next_at)
       SELECT tenant_id, id, ?, ?, ?, ? FROM calendars WHERE tenant_id = ? AND id = ?`,
      r.prompt,
      r.instructions,
      r.everyDays,
      r.nextAt,
      tenantId,
      calendarId,
    );
    this.reopenCalendar(tenantId, calendarId);
    return Number(res.lastInsertRowid);
  }
  updateCalendarRecurrence(tenantId: number, id: number, r: { prompt: string; instructions: string; everyDays: number; nextAt: string }) {
    run(
      this.db,
      "UPDATE calendar_recurrences SET prompt = ?, instructions = ?, every_days = ?, next_at = ? WHERE tenant_id = ? AND id = ?",
      r.prompt,
      r.instructions,
      r.everyDays,
      r.nextAt,
      tenantId,
      id,
    );
  }
  deleteCalendarRecurrence(tenantId: number, id: number) {
    run(this.db, "DELETE FROM calendar_recurrences WHERE tenant_id = ? AND id = ?", tenantId, id);
  }
  dueCalendarRecurrences() {
    return all<CalendarRecurrenceRow>(this.db, "SELECT * FROM calendar_recurrences WHERE next_at <= datetime('now') ORDER BY next_at, id");
  }
  /**
   * Creates the due entry and moves the prompt to its next date in the future, in one transaction.
   * Dates missed while the server was down are skipped, so they don't all get written at once.
   */
  spawnCalendarEntry(r: CalendarRecurrenceRow) {
    this.db.exec("BEGIN");
    try {
      const id = this.createCalendarEntry(r.tenant_id, r.calendar_id, { subject: r.prompt, instructions: r.instructions, publishAt: r.next_at });
      run(this.db, "UPDATE calendar_entries SET recurring = 1 WHERE tenant_id = ? AND id = ?", r.tenant_id, id);
      run(
        this.db,
        `UPDATE calendar_recurrences SET next_at = datetime(next_at,
           '+' || (every_days * (CAST((julianday('now') - julianday(next_at)) / every_days AS INTEGER) + 1)) || ' days')
         WHERE tenant_id = ? AND id = ?`,
        r.tenant_id,
        r.id,
      );
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
  private reopenCalendar(tenantId: number, id: number) {
    run(
      this.db,
      "UPDATE calendars SET notified_at = NULL, mail_attempts = 0, mail_retry_at = NULL, mail_error = NULL WHERE tenant_id = ? AND id = ?",
      tenantId,
      id,
    );
  }

  /** Adding to a finished series reopens it, so it is announced again when it next finishes. */
  createCalendarEntry(tenantId: number, calendarId: number, e: { subject: string; instructions: string; publishAt: string }) {
    const r = run(
      this.db,
      `INSERT INTO calendar_entries (tenant_id, calendar_id, subject, instructions, publish_at)
       SELECT tenant_id, id, ?, ?, ? FROM calendars WHERE tenant_id = ? AND id = ?`,
      e.subject,
      e.instructions,
      e.publishAt,
      tenantId,
      calendarId,
    );
    this.reopenCalendar(tenantId, calendarId);
    return Number(r.lastInsertRowid);
  }
  /** Changes a scheduled or failed entry and (re)schedules it. */
  rescheduleCalendarEntry(tenantId: number, id: number, e: { subject: string; instructions: string; publishAt: string }) {
    run(
      this.db,
      `UPDATE calendar_entries SET subject = ?, instructions = ?, publish_at = ?, status = 'scheduled', job_id = NULL, error = NULL
       WHERE tenant_id = ? AND id = ? AND status IN ('scheduled','failed')`,
      e.subject,
      e.instructions,
      e.publishAt,
      tenantId,
      id,
    );
  }
  deleteCalendarEntry(tenantId: number, id: number) {
    run(this.db, "DELETE FROM calendar_entries WHERE tenant_id = ? AND id = ?", tenantId, id);
  }
  calendarProgress(tenantId: number, calendarId: number) {
    return one<{ total: number; published: number }>(
      this.db,
      "SELECT COUNT(*) AS total, COUNT(published_at) AS published FROM calendar_entries WHERE tenant_id = ? AND calendar_id = ?",
      tenantId,
      calendarId,
    )!;
  }

  // The scheduler works across tenants; every row it gets carries its tenant_id for the writes.

  dueCalendarEntries() {
    return all<CalendarEntryRow>(
      this.db,
      "SELECT * FROM calendar_entries WHERE status = 'scheduled' AND publish_at <= datetime('now') ORDER BY publish_at, id",
    );
  }
  calendarEntriesWriting() {
    return all<CalendarEntryRow>(this.db, "SELECT * FROM calendar_entries WHERE status = 'writing'");
  }
  calendarBusy(tenantId: number) {
    return !!one(this.db, "SELECT 1 FROM calendar_entries WHERE tenant_id = ? AND status = 'writing'", tenantId);
  }
  /** Moves a due entry to "writing"; false when it was already taken. */
  claimCalendarEntry(tenantId: number, id: number) {
    return (
      Number(run(this.db, "UPDATE calendar_entries SET status = 'writing' WHERE tenant_id = ? AND id = ? AND status = 'scheduled'", tenantId, id).changes) === 1
    );
  }
  setCalendarEntryJob(tenantId: number, id: number, jobId: number) {
    run(this.db, "UPDATE calendar_entries SET job_id = ? WHERE tenant_id = ? AND id = ?", jobId, tenantId, id);
  }
  finishCalendarEntry(tenantId: number, id: number, r: { articleId: number } | { error: string }) {
    run(
      this.db,
      "UPDATE calendar_entries SET status = ?, article_id = ?, error = ? WHERE tenant_id = ? AND id = ?",
      "articleId" in r ? "written" : "failed",
      "articleId" in r ? r.articleId : null,
      "error" in r ? r.error : null,
      tenantId,
      id,
    );
  }
  newlyPublishedCalendarEntries() {
    return all<CalendarEntryRow>(
      this.db,
      `SELECT e.* FROM calendar_entries e JOIN articles a ON a.id = e.article_id AND a.tenant_id = e.tenant_id
       WHERE e.published_at IS NULL AND a.status = 'published'`,
    );
  }
  markCalendarEntryPublished(tenantId: number, id: number) {
    run(this.db, "UPDATE calendar_entries SET published_at = datetime('now') WHERE tenant_id = ? AND id = ?", tenantId, id);
  }
  calendarEntriesToNotify(maxAttempts: number) {
    return all<CalendarEntryRow>(
      this.db,
      `SELECT * FROM calendar_entries WHERE published_at IS NOT NULL AND notified_at IS NULL AND mail_attempts < ?
         AND (mail_retry_at IS NULL OR mail_retry_at <= datetime('now')) ORDER BY published_at, id`,
      maxAttempts,
    );
  }
  /** Calendars whose articles are all published and announced (or given up on), not yet reported finished. */
  calendarsToNotify(maxAttempts: number) {
    return all<CalendarRow>(
      this.db,
      `SELECT c.* FROM calendars c WHERE c.notified_at IS NULL AND c.mail_attempts < ?
         AND (c.mail_retry_at IS NULL OR c.mail_retry_at <= datetime('now'))
         AND EXISTS (SELECT 1 FROM calendar_entries e WHERE e.calendar_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM calendar_recurrences r WHERE r.calendar_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM calendar_entries e WHERE e.calendar_id = c.id
           AND (e.published_at IS NULL OR (e.notified_at IS NULL AND e.mail_attempts < ?)))`,
      maxAttempts,
      maxAttempts,
    );
  }
  recordCalendarEntryMail(tenantId: number, id: number, error: string | null) {
    this.recordMail("calendar_entries", tenantId, id, error);
  }
  recordCalendarMail(tenantId: number, id: number, error: string | null) {
    this.recordMail("calendars", tenantId, id, error);
  }
  private recordMail(table: "calendars" | "calendar_entries", tenantId: number, id: number, error: string | null) {
    run(
      this.db,
      `UPDATE ${table} SET notified_at = CASE WHEN ? IS NULL THEN datetime('now') END, mail_error = ?,
         mail_retry_at = datetime('now', '+' || (1 << min(mail_attempts, 8)) || ' minutes'), mail_attempts = mail_attempts + 1
       WHERE tenant_id = ? AND id = ?`,
      error,
      error,
      tenantId,
      id,
    );
  }

  // ---- static deploys --------------------------------------------------------

  createDeploy(tenantId: number, d: { userId: number | null; trigger: DeployRow["trigger"]; siteId: string }) {
    const r = run(
      this.db,
      "INSERT INTO site_deploys (tenant_id, user_id, trigger, site_id) VALUES (?, ?, ?, ?)",
      tenantId,
      d.userId,
      d.trigger,
      d.siteId,
    );
    return Number(r.lastInsertRowid);
  }
  /** Records the outcome of a deploy. Its id comes from createDeploy (same tenant). */
  finishDeploy(
    tenantId: number,
    id: number,
    p: { status: Exclude<DeployRow["status"], "running">; deployId?: string | null; url?: string | null; files?: number; uploaded?: number; hash?: string | null; error?: string | null },
  ) {
    run(
      this.db,
      `UPDATE site_deploys SET status = ?, deploy_id = ?, url = ?, files = ?, uploaded = ?, hash = ?, error = ?, finished_at = datetime('now')
       WHERE tenant_id = ? AND id = ?`,
      p.status,
      p.deployId ?? null,
      p.url ?? null,
      p.files ?? 0,
      p.uploaded ?? 0,
      p.hash ?? null,
      p.error ?? null,
      tenantId,
      id,
    );
  }
  deploy(tenantId: number, id: number) {
    return one<DeployRow>(this.db, "SELECT * FROM site_deploys WHERE tenant_id = ? AND id = ?", tenantId, id);
  }
  deploys(tenantId: number, limit = 10) {
    return all<DeployRow>(this.db, "SELECT * FROM site_deploys WHERE tenant_id = ? ORDER BY id DESC LIMIT ?", tenantId, limit);
  }
  /** Last successful deploy to the given site (its hash tells whether a new export changes anything). */
  lastSucceededDeploy(tenantId: number, siteId: string) {
    return one<DeployRow>(
      this.db,
      "SELECT * FROM site_deploys WHERE tenant_id = ? AND site_id = ? AND status = 'succeeded' ORDER BY id DESC LIMIT 1",
      tenantId,
      siteId,
    );
  }

  // ---- social posts ----------------------------------------------------------

  createSocialPost(tenantId: number, p: { articleId: number; network: SocialNetwork; trigger: SocialPostRow["trigger"]; userId: number | null; text: string }) {
    const r = run(
      this.db,
      "INSERT INTO social_posts (tenant_id, article_id, network, trigger, user_id, text) VALUES (?, ?, ?, ?, ?, ?)",
      tenantId,
      p.articleId,
      p.network,
      p.trigger,
      p.userId,
      p.text,
    );
    return Number(r.lastInsertRowid);
  }
  finishSocialPost(tenantId: number, id: number, p: { status: "posted" | "failed"; text?: string; postId?: string | null; url?: string | null; error?: string | null }) {
    run(
      this.db,
      "UPDATE social_posts SET status = ?, text = COALESCE(?, text), post_id = ?, url = ?, error = ?, finished_at = datetime('now') WHERE tenant_id = ? AND id = ?",
      p.status,
      p.text ?? null,
      p.postId ?? null,
      p.url ?? null,
      p.error ?? null,
      tenantId,
      id,
    );
  }
  socialPosts(tenantId: number, limit = 20) {
    return all<SocialPostRow & { article_title: string }>(
      this.db,
      `SELECT p.*, a.title AS article_title FROM social_posts p JOIN articles a ON a.id = p.article_id AND a.tenant_id = p.tenant_id
       WHERE p.tenant_id = ? ORDER BY p.id DESC LIMIT ?`,
      tenantId,
      limit,
    );
  }
  /** The most recent social post attempt for an article, any network. */
  latestSocialPost(tenantId: number, articleId: number) {
    return one<SocialPostRow>(this.db, "SELECT * FROM social_posts WHERE tenant_id = ? AND article_id = ? ORDER BY id DESC LIMIT 1", tenantId, articleId);
  }
  /** Published articles (since `since`) that have no post attempt yet on `network`, oldest first. */
  articlesToShare(tenantId: number, network: SocialNetwork, since: string, limit = 10) {
    return all<ArticleRow>(
      this.db,
      `SELECT * FROM articles a WHERE a.tenant_id = ? AND a.status = 'published' AND a.published_at >= ?
         AND NOT EXISTS (SELECT 1 FROM social_posts p WHERE p.tenant_id = a.tenant_id AND p.article_id = a.id AND p.network = ?)
       ORDER BY a.published_at, a.id LIMIT ?`,
      tenantId,
      since,
      network,
      limit,
    );
  }
}

export function normalizeTags(tags: string[]) {
  return [...new Set(tags.map((t) => t.trim().toLowerCase().replace(/\s+/g, "-")).filter(Boolean))].slice(0, 8);
}
export function safeJson<T>(s: string | null, fallback: T): T {
  try {
    return s ? (JSON.parse(s) as T) : fallback;
  } catch {
    return fallback;
  }
}
export const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
