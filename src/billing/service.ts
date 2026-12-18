import { PolicyError } from "../ai/service.js";
import type { BillingAccountRow, Repo, Tenant, UserRow } from "../repo.js";
import type { SocialNetwork } from "../tenancy.js";
import { isPlanId, lookupKey, PLANS, planFromLookupKey, TRIAL, type BillingInterval, type Plan, type PlanId, type PlanLimits } from "./plans.js";
import { periodEnd, StripeError, verifyWebhook, type StripeApi, type StripeSubscription } from "./stripe.js";

/** Stripe subscription statuses that keep the plan working (past_due: Stripe is still retrying the card). */
const PAYING = new Set(["active", "trialing", "past_due"]);

/** Plan features that are simply on or off. */
export type PlanFeature = "netlify" | "api" | "ownKey" | "recurring";
const FEATURE_LABELS: Record<PlanFeature, string> = {
  netlify: "Static publishing to Netlify",
  api: "The REST API",
  ownKey: "Using your own AI key",
  recurring: "Recurring calendar prompts",
};

/** What a billing account may do right now. */
export interface AccountState {
  plan: Plan;
  /** 'trial', 'expired', 'none', or a Stripe subscription status. */
  status: string;
  /** Whether the plan's features and AI work are available. */
  active: boolean;
  trial: boolean;
  trialEndsAt: string | null;
  periodEnd: string | null;
  cancelAt: string | null;
  interval: BillingInterval | null;
  hasCustomer: boolean;
  /** A Stripe subscription that is still paying (change plans in the portal, not at checkout). */
  subscribed: boolean;
}

/** SQLite-style UTC time: 'YYYY-MM-DD HH:MM:SS'. */
export const sqlTime = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
const fromUnix = (s: number | null | undefined) => (s ? sqlTime(new Date(s * 1000)) : null);

const paymentRequired = (msg: string) => new PolicyError(msg, 402);

/**
 * Plans, trials and Stripe subscriptions. Billing is on only when a Stripe key is configured;
 * otherwise every check passes and sites are limited only by their own settings.
 *
 * The billing account of a site is `tenants.billing_user_id`: the user who created it. Sites
 * without one (made before billing, or by the seed script) and sites of superadmins aren't limited.
 */
export class BillingService {
  constructor(
    private repo: Repo,
    private stripe: StripeApi | null,
    private opts: { webhookSecret: string; automaticTax: boolean },
  ) {}

  get enabled() {
    return !!this.stripe;
  }

  // ---- state ------------------------------------------------------------------------------

  private state(row: BillingAccountRow | undefined, now = new Date()): AccountState {
    if (!row)
      return { plan: PLANS[TRIAL.plan], status: "none", active: false, trial: false, trialEndsAt: null, periodEnd: null, cancelAt: null, interval: null, hasCustomer: false, subscribed: false };
    const plan = PLANS[isPlanId(row.plan) ? row.plan : TRIAL.plan];
    const trialLive = row.status === "trial" && !!row.trial_ends_at && row.trial_ends_at > sqlTime(now);
    const status = row.status === "trial" && !trialLive ? "expired" : row.status;
    const subscribed = !!row.stripe_subscription_id && PAYING.has(row.status);
    return {
      plan,
      status,
      active: trialLive || subscribed,
      trial: trialLive,
      trialEndsAt: row.trial_ends_at,
      periodEnd: row.period_end,
      cancelAt: row.cancel_at,
      interval: row.interval === "month" || row.interval === "year" ? row.interval : null,
      hasCustomer: !!row.stripe_customer_id,
      subscribed,
    };
  }

  /** The account's state, or null when billing doesn't apply to this user. */
  forUser(userId: number): AccountState | null {
    if (!this.enabled) return null;
    const u = this.repo.userById(userId);
    if (!u || u.is_superadmin) return null;
    return this.state(this.repo.billingAccount(userId));
  }

  /** The state of the account that pays for a site, or null when the site isn't billed. */
  forTenant(t: Tenant): (AccountState & { payerId: number }) | null {
    if (!t.billing_user_id) return null;
    const s = this.forUser(t.billing_user_id);
    return s && { ...s, payerId: t.billing_user_id };
  }

  /** One line for the admin's banner, or null when there's nothing to say. */
  notice(s: AccountState | null): string | null {
    if (!s) return null;
    if (s.trial) {
      const days = Math.max(0, Math.ceil((Date.parse(s.trialEndsAt!.replace(" ", "T") + "Z") - Date.now()) / 86_400_000));
      return `Free trial: ${days} day${days === 1 ? "" : "s"} left. Choose a plan to keep using AI after that.`;
    }
    if (s.status === "past_due") return "Your last payment failed. Update your card in Billing to keep your plan.";
    if (!s.active) return s.status === "expired" || s.status === "none" ? "Your free trial has ended. Choose a plan to use AI again." : "Your subscription has ended. Choose a plan to use AI again.";
    return null;
  }

  // ---- limits -------------------------------------------------------------------------------

  private inactiveMessage(s: AccountState) {
    return s.status === "expired" || s.status === "none"
      ? "The free trial has ended. Choose a plan in Billing to keep using AI."
      : "This site's subscription isn't active. Choose a plan in Billing to keep using AI.";
  }

  /** Before creating a site for `userId` (who would pay for it). */
  assertCanCreateSite(userId: number) {
    const s = this.forUser(userId);
    if (!s || s.status === "none") return; // a first site starts the trial
    if (!s.active) throw paymentRequired("Your trial or subscription has ended. Choose a plan in Billing to create sites.");
    const max = s.plan.limits.sites;
    if (max > 0 && this.repo.billedSites(userId).length >= max)
      throw paymentRequired(`Your ${s.plan.name} plan includes ${max} site${max === 1 ? "" : "s"}. Upgrade in Billing to add more.`);
  }

  /** After a site was created: its creator's first site starts the free trial. */
  siteCreated(userId: number, now = new Date()) {
    if (!this.forUser(userId)) return;
    this.repo.startTrial(userId, TRIAL.plan, sqlTime(new Date(now.getTime() + TRIAL.days * 86_400_000)));
  }

  /** Before any AI request on a site (called by AiService). Monthly AI quotas are shared by the account's sites. */
  assertAi(t: Tenant, kind: "article" | "theme" | "image" | "seo") {
    const s = this.forTenant(t);
    if (!s) return;
    if (!s.active) throw paymentRequired(this.inactiveMessage(s));
    if (kind === "theme") return;
    if (s.trial && kind === "article" && this.repo.billedArticlesSince(s.payerId, "1970-01-01 00:00:00") >= TRIAL.articles)
      throw paymentRequired(`The free trial includes ${TRIAL.articles} AI articles, and they've been used. Choose a plan in Billing to write more.`);
    const key = kind === "article" ? "articles" : kind === "image" ? "images" : "seo";
    const max = s.plan.limits[key];
    if (max > 0 && this.repo.billedUsageThisMonth(s.payerId)[key] >= max) {
      const what = kind === "article" ? "AI articles" : kind === "image" ? "AI images" : "AI SEO jobs";
      throw new PolicyError(`Your ${s.plan.name} plan's ${max} ${what} for this month have been used. Upgrade in Billing for more.`, 429);
    }
  }

  /** Before adding a new member to a site. */
  assertCanAddMember(t: Tenant) {
    const s = this.forTenant(t);
    if (!s) return;
    const max = s.plan.limits.members;
    if (max > 0 && this.repo.memberCount(t.id) >= max)
      throw paymentRequired(`The ${s.plan.name} plan includes ${max} team members per site. Upgrade in Billing to add more.`);
  }

  /** Whether a site's plan has a feature (sites that aren't billed have everything). */
  allows(t: Tenant, feature: PlanFeature) {
    const s = this.forTenant(t);
    return !s || (s.active && s.plan.limits[feature]);
  }

  assertFeature(t: Tenant, feature: PlanFeature) {
    if (this.allows(t, feature)) return;
    const s = this.forTenant(t)!;
    throw paymentRequired(s.active ? `${FEATURE_LABELS[feature]} isn't included in the ${s.plan.name} plan. Upgrade in Billing to use it.` : this.inactiveMessage(s));
  }

  /** Social networks the site's plan doesn't include, out of `networks`. */
  blockedNetworks(t: Tenant, networks: SocialNetwork[]): SocialNetwork[] {
    const s = this.forTenant(t);
    if (!s) return [];
    return networks.filter((n) => !s.plan.limits.networks.includes(n));
  }

  limitsFor(t: Tenant): PlanLimits | null {
    return this.forTenant(t)?.plan.limits ?? null;
  }

  // ---- Stripe -------------------------------------------------------------------------------

  private needStripe() {
    if (!this.stripe) throw new PolicyError("Billing isn't set up on this server.", 404);
    return this.stripe;
  }

  /** Starts a Stripe Checkout for a plan; returns the URL to send the user to. */
  async checkout(user: UserRow, plan: PlanId, interval: BillingInterval, origin: string): Promise<string> {
    const stripe = this.needStripe();
    const s = this.forUser(user.id);
    if (!s) throw new PolicyError("Your account isn't billed.", 409);
    if (s.subscribed) throw new PolicyError("You already have a subscription. Change plans from “Manage billing”.", 409);
    const price = await stripe.priceByLookupKey(lookupKey(plan, interval));
    if (!price) throw new PolicyError("This plan isn't set up in Stripe yet (run `pnpm stripe:setup`).", 503);
    const customer = await this.customerFor(user);
    const session = await stripe.createCheckoutSession({
      customer,
      price: price.id,
      userId: user.id,
      successUrl: `${origin}/admin/billing?checkout=success`,
      cancelUrl: `${origin}/admin/billing`,
      automaticTax: this.opts.automaticTax,
    });
    return session.url;
  }

  /** Opens the Stripe customer portal (card, invoices, plan changes, cancelling). */
  async portal(user: UserRow, origin: string): Promise<string> {
    const stripe = this.needStripe();
    const customer = this.repo.billingAccount(user.id)?.stripe_customer_id;
    if (!customer) throw new PolicyError("There's no billing account yet: choose a plan first.", 409);
    return (await stripe.createPortalSession({ customer, returnUrl: `${origin}/admin/billing` })).url;
  }

  private async customerFor(user: UserRow) {
    const existing = this.repo.billingAccount(user.id)?.stripe_customer_id;
    if (existing) return existing;
    const c = await this.stripe!.createCustomer({ email: user.email, name: user.name, userId: user.id });
    this.repo.setStripeCustomer(user.id, c.id);
    return c.id;
  }

  /**
   * Handles a Stripe webhook. Each relevant event re-reads the subscription from Stripe, so events
   * that arrive late or out of order can't leave an old state behind.
   * @returns false when the signature is wrong.
   */
  async handleWebhook(rawBody: Buffer, signature: string | undefined): Promise<boolean> {
    const event = verifyWebhook(rawBody, signature, this.opts.webhookSecret);
    if (!event) return false;
    const obj = event.data?.object ?? {};
    let subscriptionId: string | null = null;
    let userHint: number | null = null;
    if (event.type === "checkout.session.completed" && obj.mode === "subscription") {
      subscriptionId = typeof obj.subscription === "string" ? obj.subscription : null;
      userHint = Number(obj.client_reference_id) || null;
    } else if (event.type.startsWith("customer.subscription.")) {
      subscriptionId = typeof obj.id === "string" ? obj.id : null;
    } else if (event.type === "invoice.paid" || event.type === "invoice.payment_failed") {
      const parent = obj.parent as { subscription_details?: { subscription?: string } } | undefined;
      const sub = obj.subscription ?? parent?.subscription_details?.subscription;
      subscriptionId = typeof sub === "string" ? sub : null;
    }
    if (!subscriptionId) return true;
    if (!this.repo.recordBillingEvent(event.id, event.type)) return true; // already handled
    try {
      await this.syncSubscription(subscriptionId, userHint);
    } catch (err) {
      this.repo.forgetBillingEvent(event.id); // let Stripe's retry handle it
      throw err;
    }
    return true;
  }

  private async syncSubscription(id: string, userHint: number | null) {
    const sub: StripeSubscription = await this.needStripe().getSubscription(id);
    const userId = Number(sub.metadata?.user_id) || userHint || this.repo.billingAccountByCustomer(sub.customer)?.user_id;
    if (!userId || !this.repo.userById(userId)) return void console.warn(`[billing] subscription ${id}: no matching user`);
    const price = sub.items.data[0]?.price;
    const plan = planFromLookupKey(price?.lookup_key);
    if (!plan) return void console.warn(`[billing] subscription ${id}: price ${price?.id} has no AICMS lookup key`);
    // An old subscription ending must not overwrite a newer one that is paying.
    const current = this.repo.billingAccount(userId);
    if (current?.stripe_subscription_id && current.stripe_subscription_id !== sub.id && PAYING.has(current.status) && !PAYING.has(sub.status)) return;
    this.repo.saveSubscription(userId, {
      plan: plan.plan,
      interval: plan.interval,
      status: sub.status,
      customerId: sub.customer,
      subscriptionId: sub.id,
      periodEnd: fromUnix(periodEnd(sub)),
      cancelAt: sub.cancel_at ? fromUnix(sub.cancel_at) : sub.cancel_at_period_end ? fromUnix(periodEnd(sub)) : null,
    });
  }
}

export { StripeError };
