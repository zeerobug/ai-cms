import assert from "node:assert/strict";
import { test } from "node:test";
import { MockProvider } from "../src/ai/mock.js";
import { createApp } from "../src/app.js";
import { hashPassword } from "../src/auth.js";
import { markdownToBlocks } from "../src/content/blocks.js";
import { openDb } from "../src/db.js";
import { absoluteImageUrl, signBody, type ArticlePublishedPayload } from "../src/webhook/service.js";

const HOOK = "https://n8n.example.com/webhook/aicms";

type Call = { url: string; headers: Record<string, string>; body: string };
function fakeFetch(reply: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init!.headers as Record<string, string>, body: String(init!.body) });
    return reply();
  }) as typeof fetch;
  return { calls, f };
}

function setup(reply: () => Response | Promise<Response> = () => new Response("ok"), url = HOOK) {
  const { calls, f } = fakeFetch(reply);
  const ctx = createApp({ db: openDb(":memory:"), provider: new MockProvider(), webhook: { url, secret: "s3cret", fetch: f, debounceMs: 5 } });
  const owner = ctx.repo.createUser("o@w.com", "Owner", hashPassword("pw-owner-1"));
  const site = ctx.repo.createTenant({ slug: "hook", name: "Hook Site", ownerId: owner });
  const s = site.settings;
  ctx.repo.updateTenantSettings(site.id, { ...s, social: { ...s.social, siteUrl: "https://blog.example.com" } });
  const article = (title: string, status: "draft" | "published" = "published", extra: { image?: { url: string; alt: string } } = {}) =>
    ctx.repo.createArticle(site.id, { title, summary: `About ${title}`, blocks: markdownToBlocks("Body"), tags: ["news"], status, source: "human", ...extra });
  return { ...ctx, calls, site, article };
}

test("absoluteImageUrl: own /media paths get the site root; https stays; anything else is dropped", () => {
  assert.equal(absoluteImageUrl("https://b.example", "/media/x/a.png"), "https://b.example/media/x/a.png");
  assert.equal(absoluteImageUrl("https://b.example", "https://cdn.example/a.png"), "https://cdn.example/a.png");
  assert.equal(absoluteImageUrl("https://b.example", ""), null);
  assert.equal(absoluteImageUrl("https://b.example", "data:image/png;base64,xx"), null);
});

test("webhook: published articles are sent once with title, excerpt, URL, image and a signature; drafts are not", async () => {
  const { repo, webhook, calls, site, article } = setup();
  article("A draft", "draft");
  const id = article("Hello world", "published", { image: { url: "/media/hook/cover.png", alt: "A cover" } });
  await webhook.idle();

  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, HOOK);
  const body = JSON.parse(call.body) as ArticlePublishedPayload;
  assert.equal(body.event, "article.published");
  assert.equal(body.id, `hook:${id}`);
  assert.deepEqual(body.site, { slug: "hook", name: "Hook Site", url: "https://blog.example.com" });
  assert.equal(body.article.title, "Hello world");
  assert.equal(body.article.excerpt, "About Hello world");
  assert.equal(body.article.url, "https://blog.example.com/a/hello-world");
  assert.equal(body.article.imageUrl, "https://blog.example.com/media/hook/cover.png");
  assert.equal(body.article.imageAlt, "A cover");
  assert.deepEqual(body.article.tags, ["news"]);
  assert.match(body.article.publishedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(call.headers["x-aicms-event"], "article.published");
  assert.equal(call.headers["x-aicms-signature"], signBody("s3cret", call.body));

  // Editing it again (or any other change) doesn't send it a second time.
  repo.updateArticle(site.id, id, { title: "Hello world, edited", slug: "hello-world", summary: "x", seoTitle: "", seoDescription: "", blocks: markdownToBlocks("Body 2"), tags: [], status: "published", themeId: null, image: null });
  await webhook.idle();
  assert.equal(calls.length, 1);
  assert.deepEqual(
    repo.webhookDeliveries(site.id).map((d) => [d.article_id, d.status, d.http_status]),
    [[id, "sent", 200]],
  );
});

test("webhook: a failed delivery is recorded and not retried", async () => {
  const { repo, webhook, calls, site, article } = setup(() => new Response("boom", { status: 500 }));
  const id = article("Doomed");
  await webhook.idle();
  article("Next one"); // triggers another run
  await webhook.idle();
  assert.equal(calls.length, 2, "one request per article, no retry of the failed one");
  const first = repo.webhookDeliveries(site.id).find((d) => d.article_id === id)!;
  assert.equal(first.status, "failed");
  assert.equal(first.error, "HTTP 500: boom");
});

test("webhook: off without a URL; waits for a public site URL", async () => {
  const off = setup(undefined, "");
  off.article("Nothing to send");
  await off.webhook.idle();
  assert.equal(off.calls.length, 0);

  const { repo, webhook, calls, site, article } = setup();
  const s = repo.tenantById(site.id)!.settings;
  repo.updateTenantSettings(site.id, { ...s, social: { ...s.social, siteUrl: "" } });
  article("No address yet");
  await webhook.idle();
  assert.equal(calls.length, 0);
  assert.equal(repo.webhookDeliveries(site.id).length, 0);

  repo.updateTenantSettings(site.id, { ...s, social: { ...s.social, siteUrl: "https://later.example.com" } });
  await webhook.idle();
  assert.equal(calls.length, 1);
  assert.equal((JSON.parse(calls[0].body) as ArticlePublishedPayload).article.url, "https://later.example.com/a/no-address-yet");
});
