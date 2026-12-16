# Post new articles to a Facebook Page with n8n

The CMS can call a URL every time an article is published (the *article webhook*). Point it at an
[n8n](https://n8n.io) workflow and the workflow can post the article to a **Facebook Page** through
the Meta Graph API, or do anything else (Slack, newsletter, a spreadsheet…).

Facebook only allows apps to post to **Pages**. Posting to a personal profile is not possible
through the Graph API, so it isn't supported here.

> The CMS can also post to a Facebook Page by itself (**Social** tab, see the README). Use one or
> the other for a given Page, not both, or each article is posted twice. The webhook is the better
> fit when you want n8n to control the wording, add steps, or fan out to other tools.

## 1. Configure the CMS

Set these environment variables (in `.env` or your host's settings) and restart the server:

| Variable | Required | What it does |
| --- | --- | --- |
| `ARTICLE_WEBHOOK_URL` | yes | The n8n **Production URL** of the Webhook node (step 2). Unset = webhook off. |
| `ARTICLE_WEBHOOK_SECRET` | no | Any long random string. When set, every request carries an `X-AICMS-Signature` header you can verify in n8n (step 4). |

Generate a secret with `node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))'`.
Never commit either value.

The URL is platform-wide: it fires for every site, and the payload says which site the article
belongs to. To post only one site's articles, filter on `site.slug` in n8n (step 3).

Each site needs a public address so the post can link to it: the **Site URL** on the Social tab, else
its Netlify site, custom domain or `BASE_DOMAIN` subdomain. Until it has one, nothing is sent.

### When it fires

- About 15 seconds after an article is published (from the admin, the REST API, an AI job or the
  calendar), or after a pending static deploy has finished, so the link works when Facebook fetches it.
- Once per article and URL. Editing, unpublishing and republishing never send it again.
- Only for articles published after the URL was first configured: switching the webhook on doesn't
  replay the archive. Changing the URL starts afresh from that moment.
- A failed request (timeout after 10 s, or a non-2xx answer) is logged and recorded in the
  `webhook_deliveries` table, and **not retried**, so a slow n8n can never cause a double post. To send
  it again, run the n8n workflow by hand from its execution list.

### The request

`POST` with `Content-Type: application/json` and these headers:

- `X-AICMS-Event: article.published`
- `X-AICMS-Delivery: <site-slug>:<article-id>` (stable, so you can ignore duplicates)
- `X-AICMS-Signature: sha256=<hex>` (only with `ARTICLE_WEBHOOK_SECRET`): HMAC-SHA256 of the raw body

```json
{
  "event": "article.published",
  "id": "demo:42",
  "site": { "slug": "demo", "name": "Demo Blog", "url": "https://blog.example.com" },
  "article": {
    "id": 42,
    "slug": "spice-guide",
    "title": "A beginner's guide to spices",
    "excerpt": "Ten spices every kitchen needs, and how to use them.",
    "url": "https://blog.example.com/a/spice-guide",
    "imageUrl": "https://blog.example.com/media/demo/3f2a.png",
    "imageAlt": "Jars of spices on a shelf",
    "tags": ["cooking", "spices"],
    "publishedAt": "2026-12-16T16:20:00Z"
  }
}
```

`excerpt` is the article's summary (else its meta description, else empty). `imageUrl` is the cover
image as an absolute URL, or `null` when the article has none.

## 2. Create the n8n workflow

1. Create a workflow and add a **Webhook** node:
   - HTTP Method: `POST`
   - Path: leave the random one n8n generates (it's hard to guess, which keeps strangers out)
   - Respond: `Immediately`
2. Copy its **Production URL** into `ARTICLE_WEBHOOK_URL` and **activate** the workflow. The Test URL
   only works while you are watching the editor.

## 3. Post to the Page

Add a **Facebook Graph API** node after the Webhook node (optionally after an **If** node on
`{{ $json.body.site.slug }}` to keep a single site):

- Credential: a *Facebook Graph API* credential holding a **Page access token** (see below)
- Host: `Default` · HTTP Request Method: `POST` · Graph API Version: the newest offered
- Node: your Page ID (Page → About → Page transparency, or Meta Business Suite → Settings)
- Edge: `feed`
- Query parameters:
  - `message` = `{{ $json.body.article.title }}\n\n{{ $json.body.article.excerpt }}`
  - `link` = `{{ $json.body.article.url }}`

Facebook builds the link preview (title, description and cover picture) from the article page's
Open Graph tags, which every page already has, so the cover shows up without uploading it.

For a photo post instead of a link post, use Edge `photos` with `url` = `{{ $json.body.article.imageUrl }}`
and `caption` = title, excerpt and URL. Add an **If** node first, because some articles have no image.

### Getting a Page access token (needs the Page's admin)

This is the only step the CMS can't do for you, and it involves your Facebook account:

1. At [developers.facebook.com](https://developers.facebook.com/apps) create an app (type *Business*)
   and add the use case for managing Pages.
2. In the **Graph API Explorer**, pick the app, request `pages_show_list`, `pages_read_engagement`
   and `pages_manage_posts`, and generate a **User** token, logging in as an admin of the Page.
3. Exchange it for a long-lived user token (Access Token Debugger → *Extend Access Token*), then call
   `GET /me/accounts` with it in the Explorer. The `access_token` next to your Page is a Page token
   that doesn't expire while the user token stays valid.
4. In n8n, create a **Facebook Graph API** credential and paste that Page token. Keep it only in n8n.

While the Meta app is in development mode, only people with a role on the app (and admins of the Page)
can use it. That is enough to post to your own Page; App Review is only needed for other people's Pages.

## 4. Optional: verify the signature

If you set `ARTICLE_WEBHOOK_SECRET`, check the signature before posting. In the Webhook node enable
**Options → Raw Body**, then add a **Code** node (n8n needs `NODE_FUNCTION_ALLOW_BUILTIN=crypto`):

```js
const crypto = require("crypto");
const secret = $env.ARTICLE_WEBHOOK_SECRET; // set it in n8n's environment, not in the workflow
const item = $input.first();
const raw = Buffer.from(item.binary.data.data, "base64").toString("utf8");
const expected = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
const got = item.json.headers["x-aicms-signature"] || "";
if (got.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected))) {
  throw new Error("Bad signature");
}
return [{ json: JSON.parse(raw) }];
```

After this node the payload is at `$json` rather than `$json.body`, so drop `.body` from the
expressions in step 3.

## Troubleshooting

- **Nothing arrives:** check the server log for `[webhook]` lines, that the workflow is *active*, and
  that the site has a public address. Articles published before the URL was set are never sent.
- **`HTTP 404` in the log:** the CMS has the Test URL, or the workflow is inactive.
- **Facebook error `(#200)` or `(#190)`:** the token is a user token instead of a Page token, lacks
  `pages_manage_posts`, or has expired. Generate a new Page token (step 3).
