import crypto from "node:crypto";

/**
 * Minimal Stripe client (plain fetch, form-encoded requests): only the calls billing needs.
 * Tests pass a fake implementing `StripeApi` to `createApp({ stripe })`.
 */
export interface StripeSubscription {
  id: string;
  customer: string;
  status: string;
  metadata?: Record<string, string>;
  cancel_at_period_end?: boolean;
  cancel_at?: number | null;
  /** Before API version 2025-03-31 the period was on the subscription… */
  current_period_end?: number;
  items: { data: { price: { id: string; lookup_key: string | null }; current_period_end?: number }[] };
}

export interface StripeApi {
  createCustomer(input: { email: string; name: string; userId: number }): Promise<{ id: string }>;
  /** Active price with this lookup key, or null. */
  priceByLookupKey(key: string): Promise<{ id: string } | null>;
  createCheckoutSession(input: {
    customer: string;
    price: string;
    userId: number;
    successUrl: string;
    cancelUrl: string;
    automaticTax: boolean;
  }): Promise<{ id: string; url: string }>;
  createPortalSession(input: { customer: string; returnUrl: string }): Promise<{ url: string }>;
  getSubscription(id: string): Promise<StripeSubscription>;
}

export class StripeError extends Error {
  constructor(message: string, public status = 502) {
    super(message);
  }
}

/** Flattens { a: { b: [1] } } into Stripe's form encoding: a[b][0]=1. */
export function formEncode(obj: Record<string, unknown>, prefix = "", out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item, i) => (typeof item === "object" ? formEncode(item as Record<string, unknown>, `${key}[${i}]`, out) : out.append(`${key}[${i}]`, String(item))));
    else if (typeof v === "object") formEncode(v as Record<string, unknown>, key, out);
    else out.append(key, String(v));
  }
  return out;
}

export function httpStripe(secretKey: string, base = "https://api.stripe.com"): StripeApi {
  async function call<T>(method: "GET" | "POST", path: string, params: Record<string, unknown> = {}, idempotencyKey?: string): Promise<T> {
    const body = formEncode(params).toString();
    const url = method === "GET" && body ? `${base}${path}?${body}` : `${base}${path}`;
    const headers: Record<string, string> = { authorization: `Bearer ${secretKey}` };
    if (method === "POST") headers["content-type"] = "application/x-www-form-urlencoded";
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    const res = await fetch(url, { method, headers, body: method === "POST" ? body : undefined, signal: AbortSignal.timeout(20_000) });
    const data = (await res.json().catch(() => null)) as (T & { error?: { message?: string } }) | null;
    if (!res.ok || !data) throw new StripeError(`Stripe: ${data?.error?.message ?? `HTTP ${res.status}`}`);
    return data;
  }
  return {
    createCustomer: ({ email, name, userId }) =>
      call("POST", "/v1/customers", { email, name: name || undefined, metadata: { user_id: userId } }, `aicms-customer-${userId}`),
    async priceByLookupKey(key) {
      const r = await call<{ data: { id: string }[] }>("GET", "/v1/prices", { lookup_keys: [key], active: true, limit: 1 });
      return r.data[0] ?? null;
    },
    createCheckoutSession: (i) =>
      call("POST", "/v1/checkout/sessions", {
        mode: "subscription",
        customer: i.customer,
        client_reference_id: String(i.userId),
        line_items: [{ price: i.price, quantity: 1 }],
        subscription_data: { metadata: { user_id: i.userId } },
        success_url: i.successUrl,
        cancel_url: i.cancelUrl,
        allow_promotion_codes: true,
        billing_address_collection: "required",
        tax_id_collection: { enabled: true },
        // Needed with an existing customer, so the address and VAT ID typed at checkout are kept.
        customer_update: { address: "auto", name: "auto" },
        automatic_tax: i.automaticTax ? { enabled: true } : undefined,
      }),
    createPortalSession: ({ customer, returnUrl }) => call("POST", "/v1/billing_portal/sessions", { customer, return_url: returnUrl }),
    getSubscription: (id) => call("GET", `/v1/subscriptions/${encodeURIComponent(id)}`),
  };
}

/**
 * Checks a webhook's `Stripe-Signature` header (HMAC-SHA256 of "<t>.<raw body>" with the endpoint
 * secret) and returns the parsed event, or null when the signature or timestamp is wrong.
 */
export function verifyWebhook(rawBody: Buffer | string, header: string | undefined, secret: string, now = Date.now(), toleranceSec = 300) {
  if (!header || !secret) return null;
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v ?? "");
  if (!Number.isFinite(t) || !sigs.length || Math.abs(now / 1000 - t) > toleranceSec) return null;
  const body = typeof rawBody === "string" ? rawBody : rawBody.toString("utf8");
  const expected = crypto.createHmac("sha256", secret).update(`${t}.${body}`).digest();
  const ok = sigs.some((s) => {
    const given = Buffer.from(s, "hex");
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
  if (!ok) return null;
  try {
    return JSON.parse(body) as { id: string; type: string; data: { object: Record<string, unknown> } };
  } catch {
    return null;
  }
}

/** Builds a valid signature header (used by tests and the local webhook helper). */
export function signWebhook(body: string, secret: string, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${crypto.createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

/** End of the current billing period (unix seconds), wherever the API version puts it. */
export const periodEnd = (s: StripeSubscription) => s.items.data[0]?.current_period_end ?? s.current_period_end ?? null;
