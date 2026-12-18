import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { MockProvider } from "../src/ai/mock.js";
import { createApp } from "../src/app.js";
import { hashPassword } from "../src/auth.js";
import { lookupKey, planFromLookupKey } from "../src/billing/plans.js";
import { formEncode, signWebhook, verifyWebhook, type StripeApi, type StripeSubscription } from "../src/billing/stripe.js";
import { openDb, run } from "../src/db.js";

const SECRET = "whsec_test_secret";

/** In-memory Stripe: records calls; subscriptions are set by the test. */
const calls: { fn: string; args: unknown }[] = [];
const subscriptions = new Map<string, StripeSubscription>();
const fakeStripe: StripeApi = {
  async createCustomer(i) {
    calls.push({ fn: "createCustomer", args: i });
    return { id: `cus_${i.userId}` };
  },
  async priceByLookupKey(key) {
    return planFromLookupKey(key) ? { id: `price_${key}` } : null;
  },
  async createCheckoutSession(i) {
    calls.push({ fn: "createCheckoutSession", args: i });
    return { id: "cs_1", url: "https://checkout.stripe.test/cs_1" };
  },
  async createPortalSession(i) {
    calls.push({ fn: "createPortalSession", args: i });
    return { url: "https://billing.stripe.test/p_1" };
  },
  async getSubscription(id) {
    const s = subscriptions.get(id);
    if (!s) throw new Error("no such subscription");
    return s;
  },
};

const db = openDb(":memory:");
const { app, repo, ai } = createApp({ db, provider: new MockProvider(), stripe: fakeStripe, stripeWebhookSecret: SECRET });
let base = "";
let server: ReturnType<typeof app.listen>;
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

type Session = { cookie: string; csrf: string };
const call = (method: string, path: string, s: Session, body?: unknown) =>
  fetch(`${base}/admin/api${path}`, {
    method,
    headers: { cookie: s.cookie, "x-csrf-token": s.csrf, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const post = (path: string, s: Session, body: unknown = {}) => call("POST", path, s, body);
const getJson = async (path: string, s: Session) => (await call("GET", path, s)).json();

async function signup(email: string, slug: string): Promise<Session> {
  const res = await fetch(`${base}/admin/api/signup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "password-1", slug, site: slug }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  const { csrf } = await res.json();
  return { cookie: res.headers.get("set-cookie")!.split(";")[0], csrf };
}

function webhook(event: unknown, secret = SECRET) {
  const body = JSON.stringify(event);
  return fetch(`${base}/billing/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": signWebhook(body, secret) }, body });
}

function subscription(id: string, userId: number, plan: string, status: string): StripeSubscription {
  return {
    id,
    customer: `cus_${userId}`,
    status,
    metadata: { user_id: String(userId) },
    cancel_at_period_end: false,
    items: { data: [{ price: { id: `price_${plan}`, lookup_key: plan }, current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400 }] },
  };
}

let alice: Session;
const aliceId = () => repo.userByEmail("alice@x.com")!.id;

test("signup starts a 14-day Growth trial for the new site", async () => {
  alice = await signup("alice@x.com", "alice");
  const info = await getJson("/t/alice", alice);
  assert.equal(info.billing.plan, "Growth");
  assert.equal(info.billing.active, true);
  assert.equal(info.billing.isPayer, true);
  assert.match(info.billing.notice, /Free trial: 14 days left/);
  const b = await getJson("/billing", alice);
  assert.equal(b.enabled, true);
  assert.equal(b.account.status, "trial");
  assert.deepEqual(b.sites.map((s: { slug: string }) => s.slug), ["alice"]);
});

test("the trial includes 5 AI articles", async () => {
  for (let i = 0; i < 5; i++) {
    const res = await post("/t/alice/ai/article", alice, { topic: `topic number ${i}` });
    assert.equal(res.status, 202, await res.clone().text());
    await ai.wait((await res.json()).jobId);
  }
  const res = await post("/t/alice/ai/article", alice, { topic: "one too many" });
  assert.equal(res.status, 402);
  assert.match((await res.json()).error, /free trial includes 5 AI articles/);
});

test("plan limits: sites, API tokens; reserved slugs", async () => {
  let res = await post("/sites", alice, { name: "Second", slug: "alice-two" });
  assert.equal(res.status, 402);
  assert.match((await res.json()).error, /Growth plan includes 1 site/);
  res = await post("/t/alice/tokens", alice, { name: "ci" });
  assert.equal(res.status, 402);
  res = await post("/sites", alice, { name: "Billing", slug: "billing" });
  assert.equal(res.status, 409);
});

test("checkout needs a known plan and creates one Stripe customer", async () => {
  let res = await post("/billing/checkout", alice, { plan: "gold", interval: "month" });
  assert.equal(res.status, 400);
  res = await post("/billing/checkout", alice, { plan: "business", interval: "year" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).url, "https://checkout.stripe.test/cs_1");
  const session = calls.find((c) => c.fn === "createCheckoutSession")!.args as Record<string, unknown>;
  assert.equal(session.price, `price_${lookupKey("business", "year")}`);
  assert.equal(session.customer, `cus_${aliceId()}`);
  assert.match(String(session.successUrl), /\/admin\/billing\?checkout=success$/);
  await post("/billing/checkout", alice, { plan: "starter", interval: "month" });
  assert.equal(calls.filter((c) => c.fn === "createCustomer").length, 1);
});

test("webhooks: bad signatures are refused", async () => {
  const res = await webhook({ id: "evt_bad", type: "customer.subscription.updated", data: { object: { id: "sub_x" } } }, "whsec_wrong");
  assert.equal(res.status, 400);
});

test("a completed checkout activates the plan; its limits apply", async () => {
  subscriptions.set("sub_1", subscription("sub_1", aliceId(), lookupKey("business", "year"), "active"));
  const event = { id: "evt_1", type: "checkout.session.completed", data: { object: { mode: "subscription", subscription: "sub_1", client_reference_id: String(aliceId()) } } };
  assert.equal((await webhook(event)).status, 200);
  assert.equal((await webhook(event)).status, 200); // delivered twice: handled once
  const b = await getJson("/billing", alice);
  assert.equal(b.account.plan, "business");
  assert.equal(b.account.interval, "year");
  assert.equal(b.account.subscribed, true);
  assert.equal(b.notice, null);
  // A subscriber changes plans in the portal, not through a second checkout.
  assert.equal((await post("/billing/checkout", alice, { plan: "starter", interval: "month" })).status, 409);
  assert.equal((await (await post("/billing/portal", alice)).json()).url, "https://billing.stripe.test/p_1");
  // Business: AI works again, 3 sites, API tokens.
  assert.equal((await post("/t/alice/ai/article", alice, { topic: "after paying" })).status, 202);
  assert.equal((await post("/sites", alice, { name: "Two", slug: "alice-two" })).status, 201);
  assert.equal((await post("/sites", alice, { name: "Three", slug: "alice-three" })).status, 201);
  assert.equal((await post("/sites", alice, { name: "Four", slug: "alice-four" })).status, 402);
  const tok = await post("/t/alice/tokens", alice, { name: "ci" });
  assert.equal(tok.status, 201);
  const { token } = await tok.json();
  assert.equal((await fetch(`${base}/api/v1/articles`, { headers: { authorization: `Bearer ${token}` } })).status, 200);

  // Downgraded to Starter in the portal: the API stops, only LinkedIn may be switched on.
  subscriptions.set("sub_1", subscription("sub_1", aliceId(), lookupKey("starter", "month"), "active"));
  await webhook({ id: "evt_2", type: "customer.subscription.updated", data: { object: { id: "sub_1" } } });
  assert.equal((await fetch(`${base}/api/v1/articles`, { headers: { authorization: `Bearer ${token}` } })).status, 402);
  const social = (networks: string[]) => call("PUT", "/t/alice/social", alice, { networks, auto: false, siteUrl: "", linkedinAuthor: "", facebookPageId: "" });
  assert.equal((await social(["linkedin"])).status, 200);
  const x = await social(["linkedin", "x"]);
  assert.equal(x.status, 402);
  assert.match((await x.json()).error, /X isn't included/);
  const rec = await post("/t/alice/calendar", alice, { name: "Weekly", notifyEmail: "alice@x.com" });
  const cal = await rec.json();
  assert.equal((await post(`/t/alice/calendar/${cal.id}/recurrences`, alice, { prompt: "weekly news", everyDays: 7, nextAt: new Date(Date.now() + 86400000).toISOString() })).status, 402);
});

test("a cancelled subscription stops AI but keeps the sites", async () => {
  subscriptions.set("sub_1", subscription("sub_1", aliceId(), lookupKey("starter", "month"), "canceled"));
  await webhook({ id: "evt_3", type: "customer.subscription.deleted", data: { object: { id: "sub_1" } } });
  const res = await post("/t/alice/ai/article", alice, { topic: "after cancelling" });
  assert.equal(res.status, 402);
  assert.equal((await fetch(`${base}/s/alice`)).status, 200);
  const info = await getJson("/t/alice", alice);
  assert.equal(info.billing.active, false);
  assert.match(info.billing.notice, /subscription has ended/);
});

test("an expired trial blocks AI and new sites", async () => {
  const bob = await signup("bob@x.com", "bob");
  run(db, "UPDATE billing_accounts SET trial_ends_at = '2000-01-01 00:00:00' WHERE user_id = ?", repo.userByEmail("bob@x.com")!.id);
  assert.equal((await post("/t/bob/ai/theme", bob, { prompt: "calm and serif" })).status, 402);
  assert.equal((await post("/sites", bob, { name: "More", slug: "bob-two" })).status, 402);
  assert.match((await getJson("/billing", bob)).notice, /trial has ended/);
});

test("sites made before billing (no payer) and superadmins aren't limited", async () => {
  const owner = repo.createUser("legacy@x.com", "Legacy", hashPassword("password-1"));
  repo.createTenant({ slug: "legacy", name: "Legacy", ownerId: owner });
  const res = await fetch(`${base}/admin/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "legacy@x.com", password: "password-1" }) });
  const s = { cookie: res.headers.get("set-cookie")!.split(";")[0], csrf: (await res.json()).csrf };
  assert.equal((await getJson("/t/legacy", s)).billing, null);
  assert.equal((await post("/t/legacy/ai/article", s, { topic: "no limits here" })).status, 202);
  assert.equal((await post("/t/legacy/tokens", s, { name: "ci" })).status, 201);
});

test("webhook signatures and form encoding", () => {
  const body = JSON.stringify({ id: "evt", type: "x", data: { object: {} } });
  const now = Date.now();
  assert.ok(verifyWebhook(body, signWebhook(body, "s", Math.floor(now / 1000)), "s", now));
  assert.equal(verifyWebhook(body, signWebhook(body, "s", Math.floor(now / 1000) - 3600), "s", now), null);
  assert.equal(verifyWebhook(body + " ", signWebhook(body, "s"), "s"), null);
  assert.equal(verifyWebhook(body, undefined, "s"), null);
  assert.equal(
    formEncode({ line_items: [{ price: "p", quantity: 1 }], metadata: { user_id: 3 }, skip: undefined }).toString(),
    "line_items%5B0%5D%5Bprice%5D=p&line_items%5B0%5D%5Bquantity%5D=1&metadata%5Buser_id%5D=3",
  );
  assert.deepEqual(planFromLookupKey("aicms_growth_yearly"), { plan: "growth", interval: "year" });
  assert.equal(planFromLookupKey("aicms_gold_monthly"), null);
});
