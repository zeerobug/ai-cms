import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { MockProvider } from "../src/ai/mock.js";
import { createApp } from "../src/app.js";
import { hashPassword } from "../src/auth.js";
import { openDb, run } from "../src/db.js";
import type { MailMessage } from "../src/mail/mailer.js";
import { TenantSettingsSchema } from "../src/tenancy.js";
import type { CalendarData } from "../src/web/admin-types.js";

const sent: MailMessage[] = [];
let mailFails = false;
const { app, repo, ai, calendar, db } = createApp({
  db: openDb(":memory:"),
  provider: new MockProvider(),
  mailer: async (m) => {
    if (mailFails) throw new Error("SMTP is down");
    sent.push(m);
  },
});
const owner = repo.createUser("o@cal.com", "Owner", hashPassword("pw-owner-1"));
repo.createUser("a@cal.com", "Author", hashPassword("pw-author-1"));
function makeSite(slug: string, autoPublish: boolean) {
  const t = repo.createTenant({ slug, name: slug.toUpperCase(), ownerId: owner });
  repo.updateTenantSettings(t.id, TenantSettingsSchema.parse({ ai: { articles: { autoPublish }, seo: { autoOptimize: false } } }));
  repo.setMembership(repo.userByEmail("a@cal.com")!.id, t.id, "author");
  return repo.tenantById(t.id)!;
}
const auto = makeSite("auto", true);
makeSite("review", false);

let base = "";
let server: ReturnType<typeof app.listen>;
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

async function login(email: string, password: string) {
  const res = await fetch(`${base}/admin/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  const cookie = res.headers.get("set-cookie")!.split(";")[0];
  const { csrf } = (await res.json()) as { csrf: string };
  return async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/admin/api/t/${path}`, {
      method,
      headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
    return { status: r.status, body: (await r.json()) as any };
  };
}

const later = () => new Date(Date.now() + 3600_000).toISOString();
const makeDue = (id: number) => run(db, "UPDATE calendar_entries SET publish_at = datetime('now', '-1 minute') WHERE id = ?", id);
/** One scheduler pass, the writing job it starts, then the pass that records and announces it. */
async function cycle(tenant: string) {
  await calendar.tick();
  for (const j of repo.jobs(repo.tenantBySlug(tenant)!.id)) await ai.wait(j.id);
  await calendar.tick();
}

test("calendar: permissions, validation and tenant isolation", async () => {
  const api = await login("o@cal.com", "pw-owner-1");
  const author = await login("a@cal.com", "pw-author-1");
  assert.equal((await author("GET", "auto/calendar")).status, 403);
  assert.equal((await api("POST", "auto/calendar", { name: "S", notifyEmail: "a@x.com, b@x.com" })).status, 400);
  const { body: c } = await api("POST", "auto/calendar", { name: "Isolated", notifyEmail: "me@x.com" });
  for (const publishAt of ["", "2030-01-01T10:00", "2001-01-01T10:00:00Z"])
    assert.equal((await api("POST", `auto/calendar/${c.id}/entries`, { subject: "Saffron", publishAt })).status, 400, publishAt);
  assert.equal((await api("POST", `auto/calendar/${c.id}/entries`, { subject: "x", publishAt: later() })).status, 400);
  const { body: e } = await api("POST", `auto/calendar/${c.id}/entries`, { subject: "Saffron", publishAt: later() });
  assert.equal((await api("POST", `review/calendar/${c.id}/entries`, { subject: "Saffron", publishAt: later() })).status, 404);
  assert.equal((await api("DELETE", `review/calendar/entries/${e.id}`)).status, 404);
  assert.equal((await api("DELETE", `review/calendar/${c.id}`)).status, 404);
  assert.equal(((await api("GET", "review/calendar")).body as CalendarData).calendars.length, 0);
  await api("DELETE", `auto/calendar/${c.id}`);
});

test("calendar: writes due articles one at a time, emails each and then the finished series", async () => {
  const api = await login("o@cal.com", "pw-owner-1");
  const { body: c } = await api("POST", "auto/calendar", { name: "Spice series", notifyEmail: "me@x.com" });
  const first = (await api("POST", `auto/calendar/${c.id}/entries`, { subject: "Saffron", publishAt: later() })).body.id;
  const second = (await api("POST", `auto/calendar/${c.id}/entries`, { subject: "Cumin", publishAt: later() })).body.id;
  await cycle("auto");
  assert.equal(repo.articles(auto.id).length, 0, "nothing is due yet");

  makeDue(first);
  makeDue(second);
  await calendar.tick();
  assert.equal(repo.jobs(auto.id).length, 1, "one article at a time");
  assert.equal(repo.calendarEntry(auto.id, second)!.status, "scheduled");

  await cycle("auto");
  await cycle("auto");
  assert.equal(repo.articles(auto.id, { status: "published" }).length, 2);
  assert.deepEqual(sent.map((m) => m.subject.split(":")[0]), ["Published", "Published", "Series finished"]);
  assert.equal(sent[0].to, "me@x.com");
  assert.match(sent[0].text, /1 of 2 published/);
  await cycle("auto");
  assert.equal(sent.length, 3, "nothing is sent twice");

  const data = (await api("GET", "auto/calendar")).body as CalendarData;
  assert.deepEqual(data.calendars[0].entries.map((e) => e.state), ["published", "published"]);
  assert.ok(data.calendars[0].finishedAt);
  assert.equal((await api("PUT", `auto/calendar/entries/${first}`, { subject: "Again", publishAt: later() })).status, 409);
});

test("calendar: review sites announce an article when someone publishes it; failed email is retried", async () => {
  const api = await login("o@cal.com", "pw-owner-1");
  const t = repo.tenantBySlug("review")!;
  sent.length = 0;
  const { body: c } = await api("POST", "review/calendar", { name: "Reviewed", notifyEmail: "me@x.com" });
  const { body: e } = await api("POST", `review/calendar/${c.id}/entries`, { subject: "Nutmeg", publishAt: later() });
  makeDue(e.id);
  await cycle("review");
  let data = (await api("GET", "review/calendar")).body as CalendarData;
  assert.equal(data.calendars[0].entries[0].state, "review");
  assert.ok(data.warning);
  assert.equal(sent.length, 0);

  mailFails = true;
  await api("POST", `review/articles/${repo.articles(t.id)[0].id}/status`, { status: "published" });
  await calendar.tick();
  data = (await api("GET", "review/calendar")).body as CalendarData;
  assert.equal(data.calendars[0].entries[0].emailError, "SMTP is down");
  assert.equal(data.calendars[0].finishedAt, null);

  mailFails = false;
  await calendar.tick();
  assert.equal(sent.length, 0, "waits before retrying");
  run(db, "UPDATE calendar_entries SET mail_retry_at = datetime('now') WHERE id = ?", e.id);
  await calendar.tick();
  assert.deepEqual(sent.map((m) => m.subject.split(":")[0]), ["Published", "Series finished"]);
});

test("calendar: a failed article is reported and can be retried", async () => {
  const api = await login("o@cal.com", "pw-owner-1");
  const settings = (enabled: boolean) => repo.updateTenantSettings(auto.id, TenantSettingsSchema.parse({ ai: { enabled, articles: { autoPublish: true }, seo: { autoOptimize: false } } }));
  const { body: c } = await api("POST", "auto/calendar", { name: "Broken", notifyEmail: "me@x.com" });
  const { body: e } = await api("POST", `auto/calendar/${c.id}/entries`, { subject: "Clove", publishAt: later() });
  settings(false);
  makeDue(e.id);
  await cycle("auto");
  let entry = ((await api("GET", "auto/calendar")).body as CalendarData).calendars[0].entries[0];
  assert.equal(entry.state, "failed");
  assert.match(entry.error!, /disabled/);

  settings(true);
  assert.equal((await api("POST", `auto/calendar/entries/${e.id}/now`)).status, 202);
  await cycle("auto");
  entry = ((await api("GET", "auto/calendar")).body as CalendarData).calendars[0].entries[0];
  assert.equal(entry.state, "published");
});

test("calendar: a recurring prompt writes every N days and never repeats a subject", async () => {
  const api = await login("o@cal.com", "pw-owner-1");
  const t = makeSite("recurring", true);
  const { body: c } = await api("POST", "recurring/calendar", { name: "Weekly", notifyEmail: "me@x.com" });
  const input = { prompt: "Spices", instructions: "", everyDays: 7, nextAt: later() };
  assert.equal((await api("POST", `recurring/calendar/${c.id}/recurrences`, { ...input, everyDays: 0 })).status, 400);
  const { body: r } = await api("POST", `recurring/calendar/${c.id}/recurrences`, input);
  assert.equal((await api("DELETE", `auto/calendar/recurrences/${r.id}`)).status, 404);

  sent.length = 0;
  // Three weeks overdue (server was down): one article, and the next date lands in the future.
  const makeRuleDue = () => run(db, "UPDATE calendar_recurrences SET next_at = datetime('now', '-22 days') WHERE id = ?", r.id);
  makeRuleDue();
  await cycle("recurring");
  await cycle("recurring");
  assert.equal(repo.articles(t.id).length, 1);
  assert.ok(repo.calendarRecurrence(t.id, r.id)!.next_at > new Date().toISOString().slice(0, 19).replace("T", " "));

  // Deleting an article doesn't make the AI forget it.
  run(db, "DELETE FROM articles WHERE tenant_id = ?", t.id);
  makeRuleDue();
  await cycle("recurring");
  assert.deepEqual(repo.coveredSubjects(t.id).map((m) => m.subject).sort(), ["Spices", "Spices (angle 2)"]);
  assert.ok(!sent.some((m) => m.subject.startsWith("Series finished")), "a recurring series doesn't finish");

  // A provider that ignores its memory gets one retry, then the entry fails instead of posting twice.
  const mock = new MockProvider();
  let calls = 0;
  const original = ai.provider;
  ai.provider = Object.assign(new MockProvider(), {
    writeArticle: (req: Parameters<MockProvider["writeArticle"]>[0]) => (calls++, mock.writeArticle({ ...req, covered: [] })),
  });
  try {
    makeRuleDue();
    await cycle("recurring");
  } finally {
    ai.provider = original;
  }
  assert.equal(calls, 2);
  assert.equal(repo.articles(t.id).length, 1);
  const data = (await api("GET", "recurring/calendar")).body as CalendarData;
  assert.match(data.calendars[0].entries.find((e) => e.state === "failed")!.error!, /repeating/);
  assert.ok(data.calendars[0].entries.every((e) => e.recurring));
});

test("calendar: long Markdown prompts are kept whole and summarized in one line", async () => {
  const api = await login("o@cal.com", "pw-owner-1");
  const t = makeSite("longprompt", true);
  sent.length = 0;
  const { body: c } = await api("POST", "longprompt/calendar", { name: "Long", notifyEmail: "me@x.com" });
  const prompt = `## Smoked **paprika**\n\n${"- one more detail to cover\n".repeat(300)}`.trim();
  assert.ok(prompt.length > 5000);
  const add = (subject: string) => api("POST", `longprompt/calendar/${c.id}/entries`, { subject, instructions: prompt, publishAt: later() });
  assert.equal((await add("x".repeat(20_001))).status, 400);
  const { status, body: e } = await add(prompt);
  assert.equal(status, 201);
  assert.equal(repo.calendarEntry(t.id, e.id)!.subject, prompt);
  makeDue(e.id);
  await cycle("longprompt");
  assert.equal(repo.articles(t.id)[0].title, "A practical guide to Smoked paprika");
  assert.match(sent[0].text, /^Subject: Smoked paprika$/m);
});
