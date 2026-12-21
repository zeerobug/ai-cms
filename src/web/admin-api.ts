import crypto from "node:crypto";
import { safeUrl } from "../util/html.js";
import { MAX_PROMPT_LENGTH, promptSummary } from "../ai/limits.js";
import type { BillingService } from "../billing/service.js";
import { isInterval, isPlanId, PLAN_IDS, PLANS, TRIAL } from "../billing/plans.js";
import { StripeError } from "../billing/stripe.js";
import type { CalendarService } from "../calendar/service.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { ZodError } from "zod";
import { ArticleJobInput, PolicyError, type AiService } from "../ai/service.js";
import { csrfToken as csrfFor, hashPassword, SESSION_COOKIE, setSessionCookie, verifyPassword } from "../auth.js";
import { blocksToMarkdown, markdownToBlocks, slugify } from "../content/blocks.js";
import { isImageUrl, MAX_IMAGE_BYTES, mediaUrl, sniffImage } from "../content/media.js";
import { seoGaps } from "../content/seo.js";
import { PublishError, type PublishService } from "../publish/service.js";
import { CRED_FIELDS, NETWORK_LABELS } from "../social/networks.js";
import { SocialError, SocialService } from "../social/service.js";
import { safeJson, type ArticleImage, type ArticleRow, type CalendarEntryRow, type DeployRow, type JobRow, type MediaRow, type Repo, type Tenant } from "../repo.js";
import { AI_PROVIDERS, atLeast, can, ROLES, SOCIAL_NETWORKS, TenantSettingsSchema, type Role, type SocialNetwork } from "../tenancy.js";
import { MAX_PALETTE_INPUT, paletteToColors, parsePalette } from "../themes/palette.js";
import { normalizeTheme } from "../themes/spec.js";
import { decryptSecret, encryptSecret, maskSecret } from "../util/secrets.js";
import { requestOrigin, siteInfo } from "./site.js";
import {
  PERMISSION_LIST,
  type ArticleDetail,
  type ArticleInput,
  type ArticleSummary,
  type CalendarData,
  type CalendarEntryInput,
  type CalendarEntryItem,
  type CalendarInput,
  type CalendarRecurrenceInput,
  type Dashboard,
  type DeploySummary,
  type JobDetail,
  type JobSummary,
  type MediaItem,
  type MemberAdded,
  type PasswordInput,
  type Permission,
  type PublishData,
  type PublishInput,
  type SessionInfo,
  type BillingData,
  type CheckoutInput,
  type SettingsData,
  type SocialData,
  type SocialInput,
  type SocialShareInput,
  type SettingsInput,
  type SeoRequestInput,
  type SiteSummary,
  type TenantInfo,
  type ThemeDetail,
  type ThemeSummary,
} from "./admin-types.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      role?: Role;
    }
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => Number(v);
const STATUSES = ["draft", "review", "published"] as const;

/** Sends a JSON error and stops the handler. */
class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const PROVIDER_LABELS: Record<(typeof AI_PROVIDERS)[number], string> = {
  anthropic: "Anthropic (Claude)",
  openai: "OpenAI (GPT)",
  mock: "Mock (offline, for testing)",
};

/**
 * JSON API behind the React admin, mounted at /admin/api (session cookie + CSRF header).
 * Mutations must be `application/json` (blocks cross-site form posts) and carry `X-CSRF-Token`
 * once logged in (enforced by sessionMiddleware).
 */
/** Site addresses that would clash with admin pages (/admin/<slug>). */
const RESERVED_SLUGS = new Set(["login", "signup", "billing", "api", "assets"]);

export function adminApiRouter(repo: Repo, ai: AiService, publish: PublishService, social: SocialService, calendar: CalendarService, billing: BillingService) {
  const r = express.Router();
  const articleSummary = makeArticleSummary(repo);

  r.use((req, _res, next) => {
    // HTML forms can only POST, so requiring JSON on POST/PUT blocks cross-site form submissions.
    // Image uploads send the raw file as image/* (forms can't send that type either).
    const imageUpload = req.method === "POST" && /^\/t\/[^/]+\/media\/?$/.test(req.path) && req.is("image/*");
    if ((req.method === "POST" || req.method === "PUT") && !req.is("application/json") && !imageUpload)
      return next(new HttpError(415, "Expected application/json"));
    next();
  });

  // ---- session ------------------------------------------------------------

  const session = (res: Response): SessionInfo => {
    const u = res.locals.user;
    return { user: u ? { id: u.id, email: u.email, name: u.name } : null, csrf: res.locals.csrf ?? null };
  };

  r.get("/session", (_req, res) => void res.json(session(res)));

  r.post("/login", (req, res) => {
    const user = repo.userByEmail(str(req.body.email));
    if (!user || !verifyPassword(str(req.body.password), user.password_hash)) throw new HttpError(401, "Invalid email or password.");
    loginAs(res, user.id);
    res.json(session(res));
  });

  r.post("/signup", (req, res) => {
    const email = str(req.body.email).trim().toLowerCase();
    const password = str(req.body.password);
    const slug = slugify(str(req.body.slug));
    if (!email.includes("@")) throw new HttpError(400, "Please enter a valid email.");
    if (password.length < 8) throw new HttpError(400, "Password must be at least 8 characters.");
    if (!slug) throw new HttpError(400, "Please choose a site address.");
    if (repo.userByEmail(email)) throw new HttpError(409, "That email already has an account; log in instead.");
    if (repo.tenantBySlug(slug) || RESERVED_SLUGS.has(slug)) throw new HttpError(409, "That site address is taken.");
    const userId = repo.createUser(email, str(req.body.name), hashPassword(password));
    const t = repo.createTenant({ slug, name: str(req.body.site) || slug, ownerId: userId, billingUserId: billing.enabled ? userId : undefined });
    billing.siteCreated(userId);
    loginAs(res, userId);
    res.status(201).json({ ...session(res), site: t.slug });
  });

  r.post("/logout", (_req, res) => {
    if (res.locals.sid) repo.deleteSession(res.locals.sid);
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.json({ user: null, csrf: null } satisfies SessionInfo);
  });

  function loginAs(res: Response, userId: number) {
    const sid = repo.createSession(userId);
    setSessionCookie(res, sid);
    res.locals.user = repo.userById(userId)!;
    res.locals.sid = sid;
    res.locals.csrf = csrfFor(sid);
  }

  // Everything below requires a logged-in user. The X sign-in callback is a browser navigation: it
  // checks for itself and sends a logged-out person to the login page instead of answering JSON.
  r.use((req, res, next) => (res.locals.user || (req.method === "GET" && req.path === "/social/x/callback") ? next() : next(new HttpError(401, "Not logged in."))));

  r.put("/password", (req, res) => {
    const user = res.locals.user!;
    const body = (req.body ?? {}) as Partial<PasswordInput>;
    const current = str(body.currentPassword);
    const next = str(body.newPassword);
    // 400, not 401: the admin treats a 401 as "logged out".
    if (!verifyPassword(current, user.password_hash)) throw new HttpError(400, "Your current password is wrong.");
    if (next.length < 8) throw new HttpError(400, "Password must be at least 8 characters.");
    if (next === current) throw new HttpError(400, "The new password must be different from the current one.");
    repo.changePassword(user.id, hashPassword(next), res.locals.sid!);
    res.json({ message: "Password changed. Your other sessions have been logged out." });
  });

  r.get("/sites", (_req, res) => {
    const sites: SiteSummary[] = repo.tenantsForUser(res.locals.user!.id).map((s) => ({ slug: s.slug, name: s.name, role: s.role }));
    res.json(sites);
  });

  r.post("/sites", (req, res) => {
    const slug = slugify(str(req.body.slug));
    if (!slug) throw new HttpError(400, "Please choose a slug.");
    if (repo.tenantBySlug(slug) || RESERVED_SLUGS.has(slug)) throw new HttpError(409, "That slug is taken.");
    const userId = res.locals.user!.id;
    billing.assertCanCreateSite(userId);
    const t = repo.createTenant({ slug, name: str(req.body.name) || slug, ownerId: userId, billingUserId: billing.forUser(userId) ? userId : undefined });
    billing.siteCreated(userId);
    res.status(201).json({ slug: t.slug });
  });

  // ---- billing (per user: you pay for the sites you created) ---------------------------------

  r.get("/billing", (_req, res) => {
    const user = res.locals.user!;
    const s = billing.forUser(user.id);
    const body: BillingData = {
      enabled: !!s,
      plans: PLAN_IDS.map((id) => ({ ...PLANS[id], limits: { ...PLANS[id].limits, networks: [...PLANS[id].limits.networks] } })),
      trial: { days: TRIAL.days, articles: TRIAL.articles },
      account: s && {
        plan: s.plan.id,
        status: s.status,
        active: s.active,
        trial: s.trial,
        trialEndsAt: s.trialEndsAt,
        periodEnd: s.periodEnd,
        cancelAt: s.cancelAt,
        interval: s.interval,
        hasCustomer: s.hasCustomer,
        subscribed: s.subscribed,
      },
      notice: billing.notice(s),
      sites: repo.billedSites(user.id).map(({ slug, name }) => ({ slug, name })),
      usage: repo.billedUsageThisMonth(user.id),
    };
    res.json(body);
  });

  r.post("/billing/checkout", async (req, res) => {
    const b = (req.body ?? {}) as Partial<CheckoutInput>;
    if (!isPlanId(b.plan) || !isInterval(b.interval)) throw new HttpError(400, "Choose a plan and monthly or yearly billing.");
    res.json({ url: await billing.checkout(res.locals.user!, b.plan, b.interval, requestOrigin(req)) });
  });

  r.post("/billing/portal", async (req, res) => {
    res.json({ url: await billing.portal(res.locals.user!, requestOrigin(req)) });
  });

  // ---- tenant scope ---------------------------------------------------------

  const t = express.Router({ mergeParams: true });
  r.use("/t/:tenant", (req: Request, res: Response, next: NextFunction) => {
    const tenant = repo.tenantBySlug(String(req.params.tenant));
    if (!tenant) return next(new HttpError(404, "Site not found."));
    const role = repo.roleFor(res.locals.user!.id, tenant.id);
    if (!role) return next(new HttpError(403, "You don't have access to this site."));
    res.locals.tenant = tenant;
    res.locals.role = role;
    next();
  }, t);

  const need = (perm: Permission) => (_req: Request, res: Response, next: NextFunction) =>
    can(res.locals.role!, perm) ? next() : next(new HttpError(403, `Your role (${res.locals.role}) can't do that.`));
  const tenantOf = (res: Response) => res.locals.tenant!;
  const roleOf = (res: Response) => res.locals.role!;
  const actor = (res: Response) => ({ userId: res.locals.user!.id, role: roleOf(res) });
  const canEditArticle = (res: Response, a: ArticleRow) =>
    can(roleOf(res), "article.editAny") || (a.author_id === res.locals.user!.id && a.status !== "published");
  const findArticle = (res: Response, id: unknown) => {
    const a = repo.article(tenantOf(res).id, num(id));
    if (!a) throw new HttpError(404, "Article not found.");
    return a;
  };
  const findTheme = (res: Response, id: unknown) => {
    const row = repo.theme(tenantOf(res).id, num(id));
    if (!row) throw new HttpError(404, "Theme not found.");
    return row;
  };

  t.get("/", (_req, res) => void res.json(tenantInfo(tenantOf(res), roleOf(res), ai, billing, res.locals.user!.id)));

  t.get("/dashboard", (_req, res) => {
    const tn = tenantOf(res);
    const body: Dashboard = { recentArticles: repo.articles(tn.id, { limit: 8 }).map(articleSummary), jobs: repo.jobs(tn.id, 8).map(jobSummary) };
    res.json(body);
  });

  // ---- AI requests --------------------------------------------------------

  t.post("/ai/article", (req, res) => {
    const b = req.body ?? {};
    const brief = str(b.designBrief).trim();
    const jobId = ai.requestArticle(tenantOf(res), actor(res), {
      topic: str(b.topic),
      instructions: str(b.instructions),
      tone: str(b.tone) || undefined,
      length: (["short", "medium", "long"] as const).find((l) => l === b.length),
      publish: b.publish === true,
      designLook: b.designLook === true ? brief || true : false,
      coverImage: b.coverImage === true,
    });
    res.status(202).json({ jobId });
  });

  t.post("/ai/theme", need("design.manage"), (req, res) => {
    const b = req.body ?? {};
    const jobId = ai.requestTheme(tenantOf(res), actor(res), {
      prompt: str(b.prompt),
      apply: b.apply === true,
      baseThemeId: num(b.baseThemeId) || undefined,
      palette: str(b.palette).trim() || undefined,
      heroImage: b.heroImage === true,
    });
    res.status(202).json({ jobId });
  });

  /**
   * Body: SeoRequestInput. An article needs edit rights on it; a bulk run needs editAny; the home page
   * description is a site setting (settings.manage).
   */
  t.post("/ai/seo", (req, res) => {
    const b = (req.body ?? {}) as { target?: unknown; articleId?: unknown; mode?: unknown };
    const tn = tenantOf(res);
    let input: SeoRequestInput;
    if (b.target === "article") {
      const a = findArticle(res, b.articleId);
      if (!canEditArticle(res, a)) throw new HttpError(403, "You can't edit this article.");
      input = { target: "article", articleId: a.id, mode: b.mode === "fill" ? "fill" : "replace" };
    } else if (b.target === "articles") {
      if (!can(roleOf(res), "article.editAny")) throw new HttpError(403, `Your role (${roleOf(res)}) can't do that.`);
      input = { target: "articles" };
    } else if (b.target === "site") {
      if (!can(roleOf(res), "settings.manage")) throw new HttpError(403, `Your role (${roleOf(res)}) can't do that.`);
      input = { target: "site" };
    } else throw new HttpError(400, "target must be article, articles or site.");
    res.status(202).json({ jobId: ai.requestSeo(tn, actor(res), input) });
  });

  t.get("/jobs/:id", (req, res) => {
    const job = repo.job(tenantOf(res).id, num(req.params.id));
    if (!job) throw new HttpError(404, "Job not found.");
    const body: JobDetail = {
      id: job.id,
      kind: job.kind,
      status: job.status,
      request: jobRequest(job),
      result: safeJson(job.result, null),
      error: job.error,
      usage: safeJson(job.usage, null),
    };
    res.json(body);
  });

  // ---- articles -----------------------------------------------------------

  t.get("/articles", (req, res) => {
    const status = STATUSES.find((s) => s === req.query.status);
    res.json(repo.articles(tenantOf(res).id, { status }).map(articleSummary));
  });

  t.get("/articles/:id", (req, res) => {
    const tn = tenantOf(res);
    const role = roleOf(res);
    const base = {
      statuses: can(role, "article.publish") ? [...STATUSES] : STATUSES.filter((s) => s !== "published"),
      themes: repo.themes(tn.id).map((th) => ({ id: th.id, name: th.name })),
    };
    if (req.params.id === "new") {
      if (!can(role, "article.create")) throw new HttpError(403, "Your role can't create articles.");
      const body: ArticleDetail = { id: null, title: "", slug: "", summary: "", seoTitle: "", seoDescription: "", tags: [], status: "draft", source: "human", aiPrompt: null, themeId: null, imageUrl: "", imageAlt: "", markdown: "", editable: true, ...base };
      return void res.json(body);
    }
    const a = findArticle(res, req.params.id);
    const view = repo.toView(a);
    const body: ArticleDetail = {
      id: a.id,
      title: a.title,
      slug: a.slug,
      summary: a.summary,
      seoTitle: a.seo_title,
      seoDescription: a.seo_description,
      tags: view.tags,
      status: a.status,
      source: a.source,
      aiPrompt: a.ai_prompt,
      themeId: a.theme_id,
      imageUrl: a.image_url,
      imageAlt: a.image_alt,
      markdown: blocksToMarkdown(view.blocks),
      editable: canEditArticle(res, a),
      ...base,
    };
    res.json(body);
  });

  t.post("/articles", need("article.create"), (req, res) => {
    const tn = tenantOf(res);
    const id = repo.createArticle(tn.id, { ...readArticle(req.body, roleOf(res)), source: "human", authorId: res.locals.user!.id });
    ai.autoSeo(tn, actor(res), id);
    res.status(201).json({ id });
  });

  t.put("/articles/:id", (req, res) => {
    const a = findArticle(res, req.params.id);
    if (!canEditArticle(res, a)) throw new HttpError(403, "You can't edit this article.");
    const input = readArticle(req.body, roleOf(res));
    repo.updateArticle(tenantOf(res).id, a.id, input);
    // Only on the transition to published: an editor who later clears a field on purpose isn't overridden.
    if (a.status !== "published" && input.status === "published") ai.autoSeo(tenantOf(res), actor(res), a.id);
    res.json({ id: a.id });
  });

  t.post("/articles/:id/status", (req, res) => {
    const a = findArticle(res, req.params.id);
    const status = STATUSES.find((s) => s === req.body?.status);
    if (!status) throw new HttpError(400, "Bad status.");
    const role = roleOf(res);
    const allowed = status === "published" ? can(role, "article.publish") : canEditArticle(res, a) || can(role, "article.publish");
    if (!allowed) throw new HttpError(403, "Your role can't do that.");
    repo.setArticleStatus(tenantOf(res).id, a.id, status);
    if (a.status !== "published" && status === "published") ai.autoSeo(tenantOf(res), actor(res), a.id);
    res.json({ id: a.id, status });
  });

  t.delete("/articles/:id", need("article.delete"), (req, res) => {
    repo.deleteArticle(tenantOf(res).id, findArticle(res, req.params.id).id);
    res.json({ ok: true });
  });

  // ---- themes -------------------------------------------------------------

  t.get("/themes", (_req, res) => {
    const tn = tenantOf(res);
    const body: ThemeSummary[] = repo.themes(tn.id).map((th) => {
      const spec = repo.themeSpec(th);
      return {
        id: th.id,
        name: th.name,
        source: th.source,
        prompt: th.prompt,
        active: th.id === tn.active_theme_id,
        swatch: [spec.colors.background, spec.colors.surface, spec.colors.primary, spec.colors.accent, spec.colors.text],
        description: `${spec.typography.headingFont} / ${spec.typography.bodyFont} · ${spec.layout.home} · ${spec.layout.header} header`,
      };
    });
    res.json(body);
  });

  t.get("/themes/:id", need("design.manage"), (req, res) => {
    const row = findTheme(res, req.params.id);
    const spec = repo.themeSpec(row);
    const body: ThemeDetail = { id: row.id, name: row.name, spec, heroImageUrl: spec.hero.imageUrl, logoUrl: spec.logo.imageUrl, hero: { enabled: spec.hero.enabled, title: spec.hero.title, subtitle: spec.hero.subtitle, ctaLabel: spec.hero.ctaLabel, ctaHref: spec.hero.ctaHref } };
    res.json(body);
  });

  /** Body: { spec, asCopy? }. Invalid values are clamped/reset by normalizeTheme. */
  t.put("/themes/:id", need("design.manage"), (req, res) => {
    const tn = tenantOf(res);
    const row = findTheme(res, req.params.id);
    if (req.body?.spec === undefined || typeof req.body.spec !== "object") throw new HttpError(400, "Expected a theme spec object.");
    const spec = normalizeTheme(req.body.spec, repo.themeSpec(row));
    if (req.body.asCopy === true) {
      const id = repo.createTheme(tn.id, { ...spec, name: `${spec.name} (copy)` }, "manual");
      return void res.status(201).json({ id, message: "Saved as a new theme." });
    }
    repo.updateTheme(tn.id, row.id, spec);
    res.json({ id: row.id, message: "Theme saved." });
  });

  t.post("/themes/palette", need("design.manage"), (req, res) => {
    const tn = tenantOf(res);
    const b = req.body ?? {};
    const text = str(b.palette);
    if (text.length > MAX_PALETTE_INPUT) throw new HttpError(413, "That palette is too large (64 KB max).");
    const palette = parsePalette(text);
    if (!palette.colors.length) throw new HttpError(400, "No colors found in the palette. Use values like #1d3557, rgb(29, 53, 87) or a palette file.");
    const baseRow = num(b.baseThemeId) ? findTheme(res, b.baseThemeId) : undefined;
    const current = baseRow ? repo.themeSpec(baseRow) : repo.activeTheme(tn);
    const name = str(b.name).trim() || `${current.name} (palette)`;
    const spec = normalizeTheme({ ...current, name, colors: paletteToColors(palette, current.colors) }, current);
    const id = repo.createTheme(tn.id, spec, "manual");
    const apply = b.apply === true;
    if (apply) repo.activateTheme(tn.id, id);
    const n = palette.colors.length;
    res.status(201).json({ id, message: `Theme “${spec.name}” created from ${n} color${n === 1 ? "" : "s"}${apply ? " and applied" : ""}.` });
  });

  /** Body: { url } sets the hero image (and switches the hero on, "image" style); { url: null } removes it. */
  t.put("/themes/:id/hero-image", need("design.manage"), (req, res) => {
    const tn = tenantOf(res);
    const row = findTheme(res, req.params.id);
    const url = req.body?.url;
    if (url !== null && !isImageUrl(url)) throw new HttpError(400, "The hero image must be an https URL or an uploaded image.");
    const spec = repo.themeSpec(row);
    spec.hero = url
      ? { ...spec.hero, enabled: true, style: "image", imageUrl: url }
      : { ...spec.hero, imageUrl: "", style: spec.hero.style === "image" ? "gradient" : spec.hero.style };
    repo.updateTheme(tn.id, row.id, normalizeTheme(spec, spec));
    res.json({ message: url ? "Hero image set." : "Hero image removed." });
  });

  /** Body: { title, subtitle, ctaLabel, ctaHref } (all strings). Empty title/subtitle fall back to the site name/tagline; the button needs both label and link. */
  t.put("/themes/:id/hero-text", need("design.manage"), (req, res) => {
    const tn = tenantOf(res);
    const row = findTheme(res, req.params.id);
    const b = req.body ?? {};
    for (const k of ["title", "subtitle", "ctaLabel", "ctaHref"]) if (typeof b[k] !== "string") throw new HttpError(400, `${k} must be text.`);
    const ctaLabel = b.ctaLabel.trim();
    const ctaHref = b.ctaHref.trim();
    if ((ctaLabel || ctaHref) && !(ctaLabel && safeUrl(ctaHref))) throw new HttpError(400, "The button needs a label and a link (a path like /tag/news, or an https URL).");
    const spec = repo.themeSpec(row);
    spec.hero = { ...spec.hero, title: b.title.trim(), subtitle: b.subtitle.trim(), ctaLabel, ctaHref };
    if (b.enabled === true) spec.hero.enabled = true;
    repo.updateTheme(tn.id, row.id, normalizeTheme(spec, spec));
    res.json({ message: "Hero text saved." });
  });

  /** Body: { url } sets the site logo shown in the header; { url: null } removes it. */
  t.put("/themes/:id/logo", need("design.manage"), (req, res) => {
    const tn = tenantOf(res);
    const row = findTheme(res, req.params.id);
    const url = req.body?.url;
    if (url !== null && !isImageUrl(url)) throw new HttpError(400, "The logo must be an https URL or an uploaded image.");
    const spec = repo.themeSpec(row);
    spec.logo = { imageUrl: url ?? "" };
    repo.updateTheme(tn.id, row.id, normalizeTheme(spec, spec));
    res.json({ message: url ? "Logo set." : "Logo removed." });
  });

  // ---- media library (images for heroes and articles) ----------------------

  t.get("/media", need("article.create"), (_req, res) => {
    const tn = tenantOf(res);
    res.json(repo.mediaList(tn.id).map((m) => mediaItemFor(tn, m)));
  });

  /** Raw image body (Content-Type: image/*), optional ?alt=. The format is checked from the bytes. */
  t.post("/media", need("article.create"), express.raw({ type: "image/*", limit: MAX_IMAGE_BYTES }), (req, res) => {
    const tn = tenantOf(res);
    const data = Buffer.isBuffer(req.body) ? req.body : null;
    if (!data?.length) throw new HttpError(400, "Send the image file as the request body.");
    const type = sniffImage(data);
    if (!type) throw new HttpError(415, "Unsupported image. Use PNG, JPEG, WebP or GIF.");
    const m = repo.createMedia(tn.id, { data, type, alt: str(req.query.alt), source: "upload", userId: res.locals.user!.id });
    res.status(201).json(mediaItemFor(tn, m));
  });

  /** Body: ImageGenerateInput. Waits for the image (subject to the site's AI policy and image quota). */
  t.post("/media/generate", need("article.create"), async (req, res) => {
    const tn = tenantOf(res);
    const b = req.body ?? {};
    const m = await ai.generateImage(tn, actor(res), {
      prompt: str(b.prompt),
      aspect: (["landscape", "square", "portrait"] as const).find((a) => a === b.aspect),
      alt: str(b.alt) || undefined,
    });
    res.status(201).json(mediaItemFor(tn, m));
  });

  t.delete("/media/:id", need("media.delete"), (req, res) => {
    const tn = tenantOf(res);
    const m = repo.media(tn.id, num(req.params.id));
    if (!m) throw new HttpError(404, "Image not found.");
    repo.deleteMedia(tn.id, m.id);
    res.json({ message: "Image deleted." });
  });

  t.post("/themes/:id/activate", need("design.manage"), (req, res) => {
    const row = findTheme(res, req.params.id);
    repo.activateTheme(tenantOf(res).id, row.id);
    res.json({ message: `“${row.name}” is now live.` });
  });

  t.delete("/themes/:id", need("design.manage"), (req, res) => {
    const tn = tenantOf(res);
    const row = findTheme(res, req.params.id);
    if (row.id === tn.active_theme_id) throw new HttpError(409, "Can't delete the live theme.");
    repo.deleteTheme(tn.id, row.id);
    res.json({ ok: true });
  });

  // ---- settings, members, tokens ------------------------------------------

  t.get("/settings", need("settings.manage"), (req, res) => {
    const tn = tenantOf(res);
    const siteUrl = siteInfo(tn, `/s/${tn.slug}`, requestOrigin(req)).url;
    const stored = repo.tenantAiKey(tn.id);
    const plain = stored ? decryptSecret(stored) : null;
    const body: SettingsData = {
      name: tn.name,
      tagline: tn.tagline,
      domain: tn.domain,
      ai: tn.settings.ai,
      seo: tn.settings.seo,
      analytics: tn.settings.analytics,
      sitemapUrl: `${siteUrl}/sitemap.xml`,
      robotsUrl: `${siteUrl}/robots.txt`,
      seoMissing: ai.articlesNeedingSeo(tn, 1000).length,
      providers: [
        { value: "default", label: `Platform default (${ai.provider.name})` },
        ...AI_PROVIDERS.map((p) => ({ value: p, label: PROVIDER_LABELS[p] })),
      ],
      platformProvider: ai.provider.name,
      apiKey: { stored: !!stored, masked: plain ? maskSecret(plain) : null, unreadable: !!stored && !plain },
      members: repo.members(tn.id),
      tokens: repo.apiTokens(tn.id),
      currentUserId: res.locals.user!.id,
    };
    res.json(body);
  });

  t.put("/settings", need("settings.manage"), (req, res) => {
    const tn = tenantOf(res);
    const b = (req.body ?? {}) as Partial<SettingsInput>;
    // Static publishing has its own endpoint (PUT /publish); keep its settings as they are.
    const parsed = TenantSettingsSchema.safeParse({ ai: b.ai, seo: b.seo ?? tn.settings.seo, analytics: b.analytics ?? tn.settings.analytics, publish: tn.settings.publish, social: tn.settings.social });
    if (!parsed.success) throw new HttpError(400, "Invalid settings: " + parsed.error.issues.map((i) => i.path.join(".")).join(", "));
    const domain = str(b.domain).trim().toLowerCase() || null;
    if (domain) {
      const other = repo.tenantByDomain(domain);
      if (other && other.id !== tn.id) throw new HttpError(409, "That domain is used by another site.");
    }
    const apiKey = str(b.apiKey).trim();
    if (apiKey && (apiKey.length > 500 || /\s/.test(apiKey))) throw new HttpError(400, "That API key doesn't look valid.");
    if (apiKey) billing.assertFeature(tn, "ownKey");
    repo.updateTenant(tn.id, { name: str(b.name).trim() || tn.name, tagline: str(b.tagline), domain, settings: parsed.data });
    if (apiKey) repo.setTenantAiKey(tn.id, encryptSecret(apiKey));
    else if (b.clearKey === true) repo.setTenantAiKey(tn.id, null);
    res.json({ message: "Settings saved." });
  });

  // ---- static publishing (Netlify) -------------------------------------------

  /** Anyone who can publish articles can see deploys and redeploy; only owners change the configuration. */
  t.get("/publish", need("article.publish"), (_req, res) => {
    const tn = tenantOf(res);
    const stored = repo.tenantPublishToken(tn.id);
    const plain = stored ? decryptSecret(stored) : null;
    const ready = publish.readiness(tn);
    const deploys = repo.deploys(tn.id, 15);
    const last = tn.settings.publish.netlifySiteId ? repo.lastSucceededDeploy(tn.id, tn.settings.publish.netlifySiteId) : undefined;
    const body: PublishData = {
      netlifySiteId: tn.settings.publish.netlifySiteId,
      auto: tn.settings.publish.auto,
      token: { stored: !!stored, masked: plain ? maskSecret(plain) : null, unreadable: !!stored && !plain },
      ready: ready.ok,
      reason: ready.ok ? null : ready.reason,
      siteUrl: last?.url ?? null,
      busy: publish.isBusy(tn.id) || deploys.some((d) => d.status === "running"),
      canConfigure: can(roleOf(res), "settings.manage"),
      deploys: deploys.map(deploySummary),
    };
    res.json(body);
  });

  t.put("/publish", need("settings.manage"), (req, res) => {
    const tn = tenantOf(res);
    const b = (req.body ?? {}) as Partial<PublishInput>;
    const parsed = TenantSettingsSchema.shape.publish.safeParse({ netlifySiteId: str(b.netlifySiteId), auto: b.auto === true });
    if (!parsed.success) throw new HttpError(400, "That doesn't look like a Netlify site ID (use the API ID from Site configuration, or the site's name).");
    const token = str(b.token).trim();
    if (token && (token.length > 500 || /\s/.test(token))) throw new HttpError(400, "That Netlify token doesn't look valid.");
    if ((parsed.data.netlifySiteId && parsed.data.netlifySiteId !== tn.settings.publish.netlifySiteId) || token) billing.assertFeature(tn, "netlify");
    // Store the token first: saving settings notifies listeners, which may schedule a deploy.
    if (token) repo.setTenantPublishToken(tn.id, encryptSecret(token));
    else if (b.clearToken === true) repo.setTenantPublishToken(tn.id, null);
    repo.updateTenantSettings(tn.id, { ...tn.settings, publish: parsed.data });
    const ready = publish.readiness(repo.tenantById(tn.id)!);
    const message = !ready.ok
      ? "Publishing settings saved."
      : parsed.data.auto
        ? "Publishing settings saved. The site will be deployed to Netlify shortly, and again after every change."
        : "Publishing settings saved. Use “Deploy now” to publish.";
    res.json({ message });
  });

  t.post("/publish/deploy", need("article.publish"), (_req, res) => {
    billing.assertFeature(tenantOf(res), "netlify");
    const id = publish.requestDeploy(tenantOf(res), res.locals.user!.id);
    res.status(202).json({ deployId: id, message: "Deploy started." });
  });

  // ---- publication calendar ------------------------------------------------------

  const calendarData = (res: Response): CalendarData => {
    const tn = tenantOf(res);
    const entry = (e: CalendarEntryRow): CalendarEntryItem => {
      const a = e.article_id ? repo.article(tn.id, e.article_id) : undefined;
      return {
        id: e.id,
        subject: e.subject,
        instructions: e.instructions,
        publishAt: e.publish_at,
        state:
          e.status !== "written" ? e.status : a?.status === "published" || (!a && e.published_at) ? "published" : a ? "review" : "removed",
        articleId: a?.id ?? null,
        articleTitle: a?.title ?? null,
        recurring: !!e.recurring,
        error: e.error,
        emailedAt: e.notified_at,
        emailError: e.notified_at ? null : e.mail_error,
      };
    };
    const s = tn.settings.ai;
    return {
      calendars: repo.calendars(tn.id).map((c) => ({
        id: c.id,
        name: c.name,
        notifyEmail: c.notify_email,
        coverImage: !!c.cover_image,
        finishedAt: c.notified_at,
        emailError: c.notified_at ? null : c.mail_error,
        entries: repo.calendarEntries(tn.id, c.id).map(entry),
        recurrences: repo.calendarRecurrences(tn.id, c.id).map((r) => ({
          id: r.id,
          prompt: r.prompt,
          instructions: r.instructions,
          everyDays: r.every_days,
          nextAt: r.next_at,
        })),
      })),
      mailConfigured: calendar.mailConfigured,
      warning: !s.enabled
        ? "AI is disabled for this site, so scheduled articles will fail. Turn it on in Settings."
        : !s.articles.autoPublish || !atLeast(roleOf(res), s.articles.minRoleToAutoPublish)
          ? "This site's AI policy doesn't let you publish AI articles directly: scheduled articles will be written on their date, then wait in review until someone publishes them."
          : null,
      defaultEmail: res.locals.user!.email,
    };
  };
  const readCalendar = (res: Response, body: unknown) => {
    const b = (body ?? {}) as Partial<CalendarInput>;
    const name = str(b.name).trim().slice(0, 100);
    const notifyEmail = str(b.notifyEmail).trim();
    if (!name) throw new HttpError(400, "Please name the series.");
    // One plain address: no lists, display names or line breaks.
    if (notifyEmail.length > 200 || !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(notifyEmail))
      throw new HttpError(400, "Please enter one valid email address.");
    return { userId: res.locals.user!.id, name, notifyEmail, coverImage: b.coverImage === true };
  };
  /** @param keep the entry's current date, which may be left as it is even though it has passed. */
  const readEntry = (body: unknown, keep?: string) => {
    const b = (body ?? {}) as Partial<CalendarEntryInput>;
    const topic = ArticleJobInput.shape.topic.safeParse(str(b.subject));
    if (!topic.success) throw new HttpError(400, `The prompt must be between 3 and ${MAX_PROMPT_LENGTH} characters.`);
    const instructions = str(b.instructions).trim();
    if (instructions.length > MAX_PROMPT_LENGTH) throw new HttpError(400, `The instructions are too long (${MAX_PROMPT_LENGTH} characters at most).`);
    const raw = str(b.publishAt);
    const date = /(Z|[+-]\d\d:?\d\d)$/.test(raw) ? new Date(raw) : new Date(NaN);
    if (Number.isNaN(date.getTime()) || date.getUTCFullYear() > 9999) throw new HttpError(400, "Please choose a publication date and time.");
    const publishAt = date.toISOString().slice(0, 19).replace("T", " ");
    // A mistyped past date would publish at once. (The form works in whole minutes.)
    if (publishAt.slice(0, 16) !== keep?.slice(0, 16) && date.getTime() < Date.now() - 5 * 60_000)
      throw new HttpError(400, "That date is in the past.");
    return { subject: topic.data, instructions, publishAt };
  };
  const readRecurrence = (body: unknown, keep?: string) => {
    const b = (body ?? {}) as Partial<CalendarRecurrenceInput>;
    const e = readEntry({ subject: b.prompt, instructions: b.instructions, publishAt: b.nextAt }, keep);
    const everyDays = Number(b.everyDays);
    if (!Number.isInteger(everyDays) || everyDays < 1 || everyDays > 365) throw new HttpError(400, "Repeat every 1 to 365 days.");
    return { prompt: e.subject, instructions: e.instructions, everyDays, nextAt: e.publishAt };
  };
  const findRecurrence = (res: Response, id: unknown) => {
    const r = repo.calendarRecurrence(tenantOf(res).id, num(id));
    if (!r) throw new HttpError(404, "Recurring prompt not found.");
    return r;
  };
  const findCalendar = (res: Response, id: unknown) => {
    const c = repo.calendar(tenantOf(res).id, num(id));
    if (!c) throw new HttpError(404, "Series not found.");
    return c;
  };
  const findEntry = (res: Response, id: unknown) => {
    const e = repo.calendarEntry(tenantOf(res).id, num(id));
    if (!e) throw new HttpError(404, "Calendar entry not found.");
    return e;
  };

  t.get("/calendar", need("article.publish"), (_req, res) => void res.json(calendarData(res)));

  t.post("/calendar", need("article.publish"), (req, res) => {
    const id = repo.createCalendar(tenantOf(res).id, readCalendar(res, req.body));
    res.status(201).json({ id });
  });

  t.put("/calendar/:id", need("article.publish"), (req, res) => {
    const c = findCalendar(res, req.params.id);
    repo.updateCalendar(tenantOf(res).id, c.id, readCalendar(res, req.body));
    res.json({ id: c.id });
  });

  t.delete("/calendar/:id", need("article.publish"), (req, res) => {
    const tn = tenantOf(res);
    const c = findCalendar(res, req.params.id);
    if (repo.calendarEntries(tn.id, c.id).some((e) => e.status === "writing"))
      throw new HttpError(409, "An article of this series is being written. Try again in a minute.");
    repo.deleteCalendar(tn.id, c.id);
    res.json({ ok: true });
  });

  t.post("/calendar/:id/entries", need("article.publish"), (req, res) => {
    const c = findCalendar(res, req.params.id);
    const id = repo.createCalendarEntry(tenantOf(res).id, c.id, readEntry(req.body));
    calendar.poke();
    res.status(201).json({ id });
  });

  t.post("/calendar/:id/recurrences", need("article.publish"), (req, res) => {
    billing.assertFeature(tenantOf(res), "recurring");
    const c = findCalendar(res, req.params.id);
    const id = repo.createCalendarRecurrence(tenantOf(res).id, c.id, readRecurrence(req.body));
    calendar.poke();
    res.status(201).json({ id });
  });

  t.put("/calendar/recurrences/:id", need("article.publish"), (req, res) => {
    const r = findRecurrence(res, req.params.id);
    repo.updateCalendarRecurrence(tenantOf(res).id, r.id, readRecurrence(req.body, r.next_at));
    calendar.poke();
    res.json({ id: r.id });
  });

  /** Stops repeating; entries and articles it already created are kept. */
  t.delete("/calendar/recurrences/:id", need("article.publish"), (req, res) => {
    const r = findRecurrence(res, req.params.id);
    repo.deleteCalendarRecurrence(tenantOf(res).id, r.id);
    calendar.poke();
    res.json({ ok: true });
  });

  t.put("/calendar/entries/:id", need("article.publish"), (req, res) => {
    const e = findEntry(res, req.params.id);
    if (e.status !== "scheduled" && e.status !== "failed") throw new HttpError(409, "This article has already been written.");
    repo.rescheduleCalendarEntry(tenantOf(res).id, e.id, readEntry(req.body, e.status === "scheduled" ? e.publish_at : undefined));
    calendar.poke();
    res.json({ id: e.id });
  });

  /** Writes a scheduled or failed entry now. */
  t.post("/calendar/entries/:id/now", need("article.publish"), (req, res) => {
    const e = findEntry(res, req.params.id);
    if (e.status !== "scheduled" && e.status !== "failed") throw new HttpError(409, "This article has already been written.");
    const publishAt = new Date().toISOString().slice(0, 19).replace("T", " ");
    repo.rescheduleCalendarEntry(tenantOf(res).id, e.id, { subject: e.subject, instructions: e.instructions, publishAt });
    calendar.poke();
    res.status(202).json({ id: e.id });
  });

  t.delete("/calendar/entries/:id", need("article.publish"), (req, res) => {
    const e = findEntry(res, req.params.id);
    if (e.status === "writing") throw new HttpError(409, "This article is being written. Try again in a minute.");
    repo.deleteCalendarEntry(tenantOf(res).id, e.id);
    calendar.poke();
    res.json({ ok: true });
  });

  // ---- social sharing (LinkedIn, X, Facebook) ----------------------------------

  /** Where X sends people back after "Connect X" (enter it in the X app's settings as the callback URL). */
  const xCallbackUrl = (req: Request) => `${req.protocol}://${req.get("host")}/admin/api/social/x/callback`;

  const socialData = (req: Request, res: Response): SocialData => {
    const tn = tenantOf(res);
    const { creds, unreadable } = social.credentials(tn.id);
    const s = tn.settings.social;
    return {
      networks: social.networkStates(tn).map((n) => ({
        network: n.network,
        label: NETWORK_LABELS[n.network],
        enabled: n.enabled,
        gap: n.gap,
        fields: CRED_FIELDS[n.network].map((f) => ({ ...f, stored: !!(creds[n.network] as Record<string, string> | undefined)?.[f.key] })),
      })),
      auto: s.auto,
      siteUrl: s.siteUrl,
      linkedinAuthor: s.linkedinAuthor,
      facebookPageId: s.facebookPageId,
      effectiveSiteUrl: social.siteRoot(tn),
      x: { ...social.xStatus(tn.id), callbackUrl: xCallbackUrl(req) },
      unreadable,
      busy: social.isBusy(tn.id) || repo.socialPosts(tn.id, 30).some((p) => p.status === "posting"),
      canConfigure: can(roleOf(res), "settings.manage"),
      articles: repo.articles(tn.id, { status: "published", limit: 30 }).map((a) => ({ id: a.id, title: a.title })),
      posts: repo.socialPosts(tn.id, 30).map((p) => ({
        id: p.id,
        articleId: p.article_id,
        articleTitle: p.article_title,
        network: p.network,
        trigger: p.trigger,
        status: p.status,
        text: p.text,
        url: p.url,
        error: p.error,
        createdAt: p.created_at,
      })),
    };
  };
  const networkList = (v: unknown): SocialNetwork[] =>
    SOCIAL_NETWORKS.filter((n) => Array.isArray(v) && v.includes(n));

  t.get("/social", need("article.publish"), (req, res) => void res.json(socialData(req, res)));

  // "Connect X": the browser goes to X, which sends it back to /social/x/callback below.
  t.post("/social/x/connect", need("settings.manage"), (req, res) => {
    res.json({ url: social.beginXConnect(tenantOf(res), res.locals.user!.id, xCallbackUrl(req)) });
  });

  // X sends the person back here (a browser navigation, so this redirects to the Social page instead of answering JSON).
  r.get("/social/x/callback", async (req, res) => {
    const state = str(req.query.state);
    const pending = social.xConnectTenant(state);
    const slug = pending === null ? null : (repo.tenantById(pending)?.slug ?? null);
    const back = (kind: "notice" | "error", msg: string) =>
      res.redirect(`/admin/${slug ? `${encodeURIComponent(slug)}/social` : ""}?${new URLSearchParams({ [kind]: msg })}`);
    const user = res.locals.user;
    if (!user) return void res.redirect("/admin/login");
    if (pending === null) return back("error", "This X sign-in link has expired. Click “Connect X account” again.");
    const role = repo.roleFor(user.id, pending);
    if (!role || !can(role, "settings.manage")) return back("error", "Your role can't connect X for this site.");
    if (req.query.error) {
      social.cancelXConnect(state);
      return back("error", req.query.error === "access_denied" ? "X sign-in was cancelled." : `X sign-in failed: ${str(req.query.error_description) || str(req.query.error)}`.slice(0, 300));
    }
    try {
      const { username } = await social.finishXConnect(state, str(req.query.code), user.id);
      back("notice", username ? `X account @${username} connected.` : "X account connected.");
    } catch (e) {
      back("error", e instanceof Error ? e.message : String(e));
    }
  });

  t.put("/social", need("settings.manage"), (req, res) => {
    const tn = tenantOf(res);
    const b = (req.body ?? {}) as Partial<SocialInput>;
    const auto = b.auto === true;
    const prev = tn.settings.social;
    const parsed = TenantSettingsSchema.shape.social.safeParse({
      networks: networkList(b.networks),
      auto,
      // Auto-posting only covers articles published after it was switched on.
      autoSince: auto ? (prev.auto && prev.autoSince ? prev.autoSince : new Date().toISOString().slice(0, 19).replace("T", " ")) : prev.autoSince,
      siteUrl: str(b.siteUrl).trim(),
      linkedinAuthor: str(b.linkedinAuthor).trim(),
      facebookPageId: str(b.facebookPageId).trim(),
    });
    if (!parsed.success) {
      const bad = parsed.error.issues[0]?.path[0];
      throw new HttpError(
        400,
        bad === "siteUrl"
          ? "The site URL must be an https:// address."
          : bad === "linkedinAuthor"
            ? "The LinkedIn author must look like urn:li:person:… or urn:li:organization:…"
            : bad === "facebookPageId"
              ? "The Facebook Page ID must be a number."
              : "Invalid social settings.",
      );
    }
    const patch: Partial<Record<SocialNetwork, Record<string, string>>> = {};
    for (const n of SOCIAL_NETWORKS) {
      const given = (b.creds ?? {})[n] as Record<string, unknown> | undefined;
      if (!given) continue;
      patch[n] = {};
      for (const f of CRED_FIELDS[n]) {
        const v = str(given[f.key]).trim();
        if (v && (v.length > 1000 || /\s/.test(v))) throw new HttpError(400, `${NETWORK_LABELS[n]}: “${f.label}” doesn't look valid.`);
        patch[n]![f.key] = v;
      }
    }
    // Networks already on stay on after a downgrade; only switching new ones on is checked.
    const blocked = billing.blockedNetworks(tn, parsed.data.networks.filter((n) => !prev.networks.includes(n)));
    if (blocked.length)
      throw new PolicyError(`${blocked.map((n) => NETWORK_LABELS[n]).join(", ")} isn't included in this site's plan. Upgrade in Billing to use it.`, 402);
    // Store the credentials first: saving settings notifies listeners, which may start posting.
    social.saveCredentials(tn.id, patch, networkList(b.clear));
    repo.updateTenantSettings(tn.id, { ...tn.settings, social: parsed.data });
    res.json({
      message: auto
        ? "Social settings saved. Articles published from now on are posted automatically."
        : "Social settings saved.",
    });
  });

  t.post("/social/post", need("article.publish"), (req, res) => {
    const b = (req.body ?? {}) as Partial<SocialShareInput>;
    const a = findArticle(res, b.articleId);
    const networks = networkList(b.networks);
    if (!networks.length) throw new HttpError(400, "Choose at least one network.");
    const ids = social.requestPost(tenantOf(res), res.locals.user!.id, a, networks, str(b.text).slice(0, 3000));
    res.status(202).json({ postIds: ids, message: `Posting to ${networks.map((n) => NETWORK_LABELS[n]).join(", ")}…` });
  });

  const roleParam = (v: unknown): Role => ROLES.find((r) => r === v) ?? "author";

  t.post("/members", need("members.manage"), (req, res) => {
    const tn = tenantOf(res);
    const email = str(req.body?.email).trim().toLowerCase();
    if (!email.includes("@")) throw new HttpError(400, "Please enter a valid email.");
    const role = roleParam(req.body?.role);
    let user = repo.userByEmail(email);
    if (!user || !repo.roleFor(user.id, tn.id)) billing.assertCanAddMember(tn);
    let tempPassword: string | undefined;
    if (!user) {
      tempPassword = crypto.randomBytes(9).toString("base64url");
      repo.createUser(email, email.split("@")[0], hashPassword(tempPassword));
      user = repo.userByEmail(email)!;
    }
    repo.setMembership(user.id, tn.id, role);
    res.json({ message: `${email} is now ${role}.`, email, tempPassword } satisfies MemberAdded);
  });

  t.delete("/members/:uid", need("members.manage"), (req, res) => {
    if (num(req.params.uid) === res.locals.user!.id) throw new HttpError(400, "You can't remove yourself.");
    repo.removeMembership(num(req.params.uid), tenantOf(res).id);
    res.json({ message: "Member removed." });
  });

  t.post("/tokens", need("settings.manage"), (req, res) => {
    billing.assertFeature(tenantOf(res), "api");
    const token = repo.createApiToken(tenantOf(res).id, str(req.body?.name).trim() || "token", roleParam(req.body?.role));
    res.status(201).json({ token });
  });

  t.delete("/tokens/:id", need("settings.manage"), (req, res) => {
    repo.deleteApiToken(tenantOf(res).id, num(req.params.id));
    res.json({ message: "Token revoked." });
  });

  // ---- fallthrough + errors -------------------------------------------------

  r.use((_req, _res, next) => next(new HttpError(404, "Not found.")));
  r.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError || err instanceof PolicyError || err instanceof PublishError || err instanceof SocialError || err instanceof StripeError) return void res.status(err.status).json({ error: err.message });
    if (err instanceof ZodError) return void res.status(400).json({ error: "Please check the form: " + err.issues.map((i) => i.message).join("; ") });
    if ((err as { type?: string })?.type === "entity.too.large")
      return void res.status(413).json({ error: `That file is too large (${MAX_IMAGE_BYTES / 1024 / 1024} MB max).` });
    console.error("[admin-api]", err);
    res.status(500).json({ error: "Internal error." });
  });

  return r;
}

// ---------------------------------------------------------------------------
// Mappers
// ---------------------------------------------------------------------------

export function tenantInfo(tn: Tenant, role: Role, ai: AiService, billing: BillingService, userId: number): TenantInfo {
  const s = tn.settings.ai;
  const b = billing.forTenant(tn);
  return {
    billing: b && { plan: b.plan.name, active: b.active, notice: billing.notice(b), isPayer: b.payerId === userId },
    slug: tn.slug,
    name: tn.name,
    tagline: tn.tagline,
    role,
    can: Object.fromEntries(PERMISSION_LIST.map((p) => [p, can(role, p)])) as Record<Permission, boolean>,
    ai: {
      enabled: s.enabled,
      provider: ai.providerNameFor(tn),
      canAutoPublish: s.articles.autoPublish && can(role, "article.create") && atLeast(role, s.articles.minRoleToAutoPublish),
      canAutoApply: s.themes.autoApply && atLeast(role, s.themes.minRoleToAutoApply),
      imageProvider: ai.imageProviderNameFor(tn),
      defaultTone: s.articles.defaultTone,
      defaultLength: s.articles.defaultLength,
      seoAuto: s.seo.autoOptimize,
    },
  };
}

const mediaItemFor = (tn: Tenant, m: MediaRow): MediaItem => ({
  id: m.id,
  url: mediaUrl(tn.slug, m.file),
  alt: m.alt,
  source: m.source,
  prompt: m.prompt,
  size: m.size,
  createdAt: m.created_at,
});

function makeArticleSummary(repo: Repo) {
  return (a: ArticleRow): ArticleSummary => ({
    id: a.id,
    title: a.title,
    status: a.status,
    source: a.source,
    updatedAt: a.updated_at,
    seoMissing: a.status === "published" && seoGaps(repo.seoFields(a)).length > 0,
    social: (() => {
      const p = repo.latestSocialPost(a.tenant_id, a.id);
      return p ? { network: p.network, status: p.status, url: p.url, error: p.error } : null;
    })(),
  });
}

function jobRequest(j: JobRow) {
  const input = safeJson<Record<string, unknown>>(j.input, {});
  return String(input.topic ?? input.prompt ?? input.label ?? "");
}

const jobSummary = (j: JobRow): JobSummary => ({ id: j.id, kind: j.kind, request: promptSummary(jobRequest(j), 120), status: j.status, error: j.error, createdAt: j.created_at });

const deploySummary = (d: DeployRow): DeploySummary => ({
  id: d.id,
  trigger: d.trigger,
  status: d.status,
  url: d.url,
  files: d.files,
  uploaded: d.uploaded,
  error: d.error,
  createdAt: d.created_at,
  finishedAt: d.finished_at,
});

function readArticle(body: Partial<ArticleInput> | undefined, role: Role) {
  const b = body ?? {};
  let status = STATUSES.find((s) => s === b.status) ?? "draft";
  if (status === "published" && !can(role, "article.publish")) status = "review";
  const tags = Array.isArray(b.tags) ? b.tags.map(String) : str(b.tags).split(",");
  const imageUrl = str(b.imageUrl).trim();
  if (imageUrl && !isImageUrl(imageUrl)) throw new HttpError(400, "The cover image must be an https URL or an uploaded image.");
  const image: ArticleImage | null = imageUrl ? { url: imageUrl, alt: str(b.imageAlt).slice(0, 300) } : null;
  return {
    title: str(b.title).trim() || "Untitled",
    slug: str(b.slug).trim(),
    summary: str(b.summary),
    seoTitle: str(b.seoTitle).trim().slice(0, 200),
    seoDescription: str(b.seoDescription),
    blocks: markdownToBlocks(str(b.markdown)),
    tags,
    status,
    themeId: num(b.themeId) || null,
    image,
  };
}
