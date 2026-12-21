import type { SocialNetwork } from "../tenancy.js";

/**
 * Paid plans. A plan belongs to a billing account (the user who created the sites and pays), and
 * its limits cover every site that account pays for. Prices are in euro cents, excluding VAT.
 * In Stripe, each price is found by its lookup key (`lookupKey`), so no price IDs live in config:
 * `pnpm stripe:setup` creates the products and prices with these keys.
 */
export const PLAN_IDS = ["starter", "growth", "business"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export const INTERVALS = ["month", "year"] as const;
export type BillingInterval = (typeof INTERVALS)[number];

export interface PlanLimits {
  /** Sites the account may own (0 = unlimited). */
  sites: number;
  /** Members per site (0 = unlimited). */
  members: number;
  /** AI articles per calendar month, shared by all the account's sites (0 = unlimited). */
  articles: number;
  /** AI images per calendar month, shared (0 = unlimited). */
  images: number;
  /** AI SEO jobs per calendar month, shared (0 = unlimited). */
  seo: number;
  /** Social networks a site may switch on. */
  networks: readonly SocialNetwork[];
  /** Static publishing to Netlify. */
  netlify: boolean;
  /** REST API tokens (/api/v1). */
  api: boolean;
  /** Storing the site's own LLM API key. */
  ownKey: boolean;
  /** Recurring prompts in the publication calendar. */
  recurring: boolean;
}

export interface Plan {
  id: PlanId;
  name: string;
  /** Euro cents per month / per year. */
  price: Record<BillingInterval, number>;
  limits: PlanLimits;
}

const ALL_NETWORKS = ["linkedin", "x", "facebook"] as const;

export const PLANS: Record<PlanId, Plan> = {
  starter: {
    id: "starter",
    name: "Starter",
    price: { month: 9900, year: 99000 },
    limits: { sites: 1, members: 3, articles: 8, images: 20, seo: 50, networks: ["linkedin"], netlify: false, api: false, ownKey: false, recurring: false },
  },
  growth: {
    id: "growth",
    name: "Growth",
    price: { month: 16900, year: 169000 },
    limits: { sites: 1, members: 10, articles: 20, images: 60, seo: 200, networks: ALL_NETWORKS, netlify: true, api: false, ownKey: false, recurring: true },
  },
  business: {
    id: "business",
    name: "Business",
    price: { month: 24900, year: 249000 },
    limits: { sites: 3, members: 0, articles: 50, images: 150, seo: 0, networks: ALL_NETWORKS, netlify: true, api: true, ownKey: true, recurring: true },
  },
};

/** Free trial: no card, the Growth plan's features, a few AI articles in total. */
export const TRIAL = { days: 14, plan: "growth" as PlanId, articles: 5 };

export const lookupKey = (plan: PlanId, interval: BillingInterval) => `aicms_${plan}_${interval}ly`;

export function planFromLookupKey(key: string | null | undefined): { plan: PlanId; interval: BillingInterval } | null {
  const m = /^aicms_([a-z]+)_(month|year)ly$/.exec(key ?? "");
  if (!m || !PLAN_IDS.includes(m[1] as PlanId)) return null;
  return { plan: m[1] as PlanId, interval: m[2] as BillingInterval };
}

export const isPlanId = (v: unknown): v is PlanId => PLAN_IDS.includes(v as PlanId);
export const isInterval = (v: unknown): v is BillingInterval => INTERVALS.includes(v as BillingInterval);
