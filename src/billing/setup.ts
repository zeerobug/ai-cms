/**
 * Creates the AICMS plans in Stripe (one product per plan, a monthly and a yearly EUR price with
 * the lookup keys billing looks for), and optionally the webhook endpoint. Safe to run again:
 * prices that already exist are left as they are.
 *
 *   STRIPE_SECRET_KEY=sk_test_… pnpm stripe:setup [--webhook-url https://cms.example.com/billing/webhook]
 *
 * To change a price later, create a new price in Stripe and move the lookup key to it
 * ("Transfer lookup key"); existing subscribers keep their old price until you migrate them.
 */
import { config } from "../config.js";
import { INTERVALS, lookupKey, PLAN_IDS, PLANS } from "./plans.js";
import { formEncode } from "./stripe.js";

const key = config.stripeSecretKey;
if (!key) {
  console.error("Set STRIPE_SECRET_KEY (use a test key, sk_test_…, first).");
  process.exit(1);
}
const flag = process.argv.indexOf("--webhook-url");
const webhookUrl = flag > 0 ? process.argv[flag + 1] : "";

async function stripe<T>(method: "GET" | "POST", path: string, params: Record<string, unknown> = {}): Promise<T> {
  const body = formEncode(params).toString();
  const res = await fetch(method === "GET" ? `https://api.stripe.com${path}?${body}` : `https://api.stripe.com${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    body: method === "POST" ? body : undefined,
  });
  const data = (await res.json()) as T & { error?: { message: string } };
  if (!res.ok) throw new Error(`${method} ${path}: ${data.error?.message ?? res.status}`);
  return data;
}

console.log(`Stripe ${key.startsWith("sk_live") ? "LIVE" : "test"} mode`);
for (const id of PLAN_IDS) {
  const plan = PLANS[id];
  const keys = INTERVALS.map((i) => lookupKey(id, i));
  const existing = await stripe<{ data: { id: string; lookup_key: string; product: string }[] }>("GET", "/v1/prices", { lookup_keys: keys, active: true, limit: 10 });
  let product = existing.data[0]?.product;
  if (!product) {
    product = (await stripe<{ id: string }>("POST", "/v1/products", { name: `AICMS ${plan.name}`, metadata: { aicms_plan: id } })).id;
    console.log(`  created product AICMS ${plan.name} (${product})`);
  }
  for (const interval of INTERVALS) {
    const lk = lookupKey(id, interval);
    const found = existing.data.find((p) => p.lookup_key === lk);
    if (found) {
      console.log(`  ${lk}: exists (${found.id})`);
      continue;
    }
    const price = await stripe<{ id: string }>("POST", "/v1/prices", {
      product,
      currency: "eur",
      unit_amount: plan.price[interval],
      recurring: { interval },
      lookup_key: lk,
      tax_behavior: "exclusive",
      nickname: `${plan.name} ${interval}ly`,
    });
    console.log(`  ${lk}: created (${price.id}), €${plan.price[interval] / 100}/${interval}`);
  }
}

if (webhookUrl) {
  const hook = await stripe<{ id: string; secret: string }>("POST", "/v1/webhook_endpoints", {
    url: webhookUrl,
    enabled_events: ["checkout.session.completed", "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted", "invoice.paid", "invoice.payment_failed"],
    description: "AICMS billing",
  });
  console.log(`\nWebhook endpoint ${hook.id} created. Set this on the server:\n  STRIPE_WEBHOOK_SECRET=${hook.secret}`);
} else {
  console.log("\nNo --webhook-url given: create the webhook in the dashboard, or run `stripe listen --forward-to localhost:3000/billing/webhook` locally.");
}
