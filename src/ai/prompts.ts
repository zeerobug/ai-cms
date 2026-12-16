import { describePalette } from "../themes/palette.js";
import { FONTS } from "../themes/spec.js";
import type { WritingStyle } from "../tenancy.js";
import type { ArticleRequest, SeoRequest, SiteSeoRequest, SocialRequest, ThemeRequest } from "./provider.js";

// Prompts shared by every LLM provider, so all backends get the same instructions.

const LENGTH_GUIDE = {
  short: "about 400-600 words",
  medium: "about 900-1300 words",
  long: "about 1800-2500 words",
} as const;

// Stable system prompts (kept byte-identical across requests so they can be cached).

const ARTICLE_ROLE = `You are the staff writer for a website running on a content management system.
You write complete, publish-ready articles and return them as structured content blocks.`;

/** "natural": reads like a person with a point of view wrote it, not a model. */
const NATURAL_RULES = `Voice:
- Write like one knowledgeable person talking to a reader, with opinions of their own. When the topic allows it,
  take a position and say why. It's fine to call something overrated or to say what you'd skip.
- Vary sentence length a lot. Some sentences should be very short. Others can run longer and wander a bit
  before they land. Vary paragraph length too; a one-sentence paragraph now and then is fine.
- Be concrete: numbers, names, places, dates, prices, a short scene or example the reader can picture.
  One precise detail beats three general claims.
- Open with something specific (a scene, a fact, a claim, a problem), not a preamble. Make the point within
  the first two sentences.
- Stop when the piece is done: end on a last concrete point, a practical next step or a thought that opens
  things up. Never recap what you already said and never add a closing moral.
- Don't hedge everything. Cut "can", "may", "often", "generally" unless they're actually needed.
- Don't end paragraphs with a tidy one-line takeaway.
- Don't anticipate and answer every possible objection. Leave some things unsaid.
- Avoid reflexive groups of three ("fast, reliable and scalable"). Use one, two or four.
- Avoid the "not just X, but Y" and "it's not X, it's Y" constructions, and questions you answer in the next
  sentence ("The result? ...").
- Contractions, mild informality and the occasional sentence fragment are fine, within the requested tone.

Stock phrases: never use filler that marks text as machine-written: empty openers ("In today's fast-paced
world", "Let's dive in"), signposting ("It's important to note", "In this article we will"), summary closers
("In conclusion", "Ultimately", "At the end of the day") and inflated words (delve, tapestry, testament,
landscape, realm, navigate, robust, seamless, leverage, foster, pivotal, crucial, game-changer, unlock,
elevate, embark). The request lists the equivalents to avoid in its language.

Formatting:
- Mostly prose paragraphs. Use a list only for things that really are a list (steps, ingredients, specs),
  at most one or two per article. Never turn an argument into bullet points.
- No bold for emphasis inside paragraphs.
- At most one em dash in the whole article. Use commas, periods, colons or parentheses instead.
- Use "heading" blocks (level 2 for sections, level 3 rarely) where they help the reader find their way;
  a short piece needs only two or three. Quotes, callouts and code blocks only where they genuinely help.`;

/** "standard": the classic clear, structured web article. */
const STANDARD_RULES = `Writing rules:
- Open with a strong first paragraph that states what the reader will get; no filler openers.
- Use "heading" blocks (level 2 for sections, level 3 for sub-sections) to structure the piece.
- Use lists, quotes, callouts and code blocks where they help the reader scan.
- Prefer concrete facts, examples and numbers over generic claims.
- End with a short concluding section or takeaway.`;

const ARTICLE_FORMAT = `Facts and format:
- Do not invent statistics, quotes, studies or named sources. If you are unsure of a specific fact, write
  around it rather than making it up.
- Inline formatting allowed in text fields: **bold**, *italic*, \`code\`, [link](https://...). No HTML.
- Only use "image" blocks if the request supplies image URLs; never make up image URLs.
- Do not repeat the title as the first block.
- Match the requested language, tone and length, and follow the request's language notes. Write as a native
  writer of that language would, not as a translation from English.

Search engine optimization:
- Pick the main search phrase a reader would type to find this article and use it naturally in the title,
  the first paragraph and at least one section heading. Never keyword-stuff; write for people first.
- Make section headings descriptive (they become the outline search engines read), not clever.
- seoTitle: at most 55 characters, main phrase near the start; the site name is appended automatically.
- seoDescription: 120-155 characters, an accurate summary that includes the main phrase and invites the click.
- slug: 3-6 lowercase words joined by hyphens, containing the main phrase.`;

const ARTICLE_SYSTEMS: Record<WritingStyle, string> = {
  natural: [ARTICLE_ROLE, NATURAL_RULES, ARTICLE_FORMAT].join("\n\n"),
  standard: [ARTICLE_ROLE, STANDARD_RULES, ARTICLE_FORMAT].join("\n\n"),
};

/** System prompt for article writing. One fixed string per style, so each stays cacheable. */
export const articleSystemPrompt = (style: WritingStyle = "natural") => ARTICLE_SYSTEMS[style] ?? ARTICLE_SYSTEMS.natural;

/** Which language-specific notes apply to a site's free-text language setting ("French", "fr-CA", "Français"...). */
export function writingLanguage(language: string): "en" | "fr" | "other" {
  const l = language.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
  if (/^(fr|french|francais|franc)(\b|[-_ (])/.test(l) || l === "fr") return "fr";
  if (/^(en|english|anglais)(\b|[-_ (])/.test(l) || l === "en") return "en";
  return "other";
}

const LANGUAGE_NOTES: Record<"en" | "fr", Record<WritingStyle, string>> = {
  en: {
    natural: `Language notes (English):
- Never use: "in today's fast-paced world", "in the ever-evolving world of", "let's dive in", "it's important to note",
  "it's worth noting", "when it comes to", "whether you're a X or a Y", "in conclusion", "in summary",
  "at the end of the day", "the bottom line", delve, tapestry, testament, realm, seamless, leverage, game-changer.
- Plain words over inflated ones: use, help, start, show (not utilize, facilitate, commence, showcase).
- Headings in sentence case, not Title Case.`,
    standard: `Language notes (English): plain words over inflated ones; avoid "delve", "in today's fast-paced world" and "in conclusion".`,
  },
  fr: {
    natural: `Language notes (French):
- Never use: « dans un monde en constante évolution », « à l'ère du numérique », « de nos jours »,
  « il est important de noter que », « il convient de souligner », « force est de constater », « plongeons dans »,
  « dans cet article, nous allons », « n'hésitez pas à », « que vous soyez X ou Y », « en conclusion »,
  « en somme », « pour conclure », « en définitive », « un véritable atout », « incontournable »,
  « révolutionner », « booster », « au cœur de ».
- Don't stack connectors at the start of sentences (« Ainsi, », « De plus, », « En effet, », « Par ailleurs, »).
  Most sentences need none.
- No English calques or anglicisms when a common French word exists. Write French, not translated English.
- French typography: guillemets « » with spaces inside, a space before : ; ! and ?, no em dash (tiret cadratin)
  used as a comma or parenthesis. Headings take a capital on the first word only.
- Pick vous or tu to fit the tone and keep it throughout.`,
    standard: `Language notes (French): French typography (« », a space before : ; ! ?), headings with a capital on the first word only, no anglicisms, no « dans un monde en constante évolution » or « en conclusion ».`,
  },
};

/** Language-specific writing notes for the user prompt (empty when there's nothing to add). */
export function languageNotes(language: string, style: WritingStyle = "natural"): string {
  const lang = writingLanguage(language);
  if (lang !== "other") return LANGUAGE_NOTES[lang][style];
  if (style === "standard") return "";
  return `Language notes (${language}): apply all the writing rules in ${language}. Avoid that language's own ` +
    `stock phrases (empty openers, "it's important to note", "in conclusion" and the like) and follow its ` +
    `typography and punctuation conventions.`;
}

/** The site's own "avoid" list: one phrase per line (commas and semicolons also separate), deduplicated. */
export function parseAvoidPhrases(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\n;,]+/)) {
    const p = raw.replace(/^[-*•\s"'«»]+|[\s"'«»]+$/g, "").trim();
    if (!p || p.length > 100 || seen.has(p.toLowerCase())) continue;
    seen.add(p.toLowerCase());
    out.push(p);
    if (out.length >= 100) break;
  }
  return out;
}

export const THEME_SYSTEM = `You are a senior web designer. You design the look and feel of a website by filling in a
theme specification for a fixed template system. You cannot write HTML or CSS; every visual decision is
expressed through the spec fields, which a shared layout engine turns into the site.

What the fields do:
- colors: page background, surface (cards/panels), text, muted (secondary text), primary (brand; used for
  links, buttons, hero band/gradient), primaryText (text on primary), accent (highlights, quote bars,
  gradient end), border. All "#rrggbb". Ensure WCAG AA contrast between text/background and
  primaryText/primary.
- typography: heading and body fonts from the allowed list (${Object.keys(FONTS).join(", ")}),
  baseSize px (14-22), scale ratio (1.1-1.6), headingWeight (300-900), headingTransform, lineHeight.
- shape: radius px (0-32), cardStyle (flat | bordered | shadow | elevated), density (compact | comfortable | airy).
- layout: maxWidth px; header (left | centered | split | minimal | bold-band); home page layout
  (grid | list | magazine [big lead story then grid] | cards | minimal [text-only list]); columns 1-4 for
  grid/cards/magazine; article layout (classic | wide | sidebar [with table of contents]); toggles for
  summaries, dates and reading time on cards.
- hero: optional banner on the home page (plain | gradient | band | image) with title/subtitle and an optional call-to-action button (ctaLabel + ctaHref; leave both empty for none, keep the current ones unless asked); leave
  title/subtitle empty to use the site name and tagline. Only use "image" with an image URL the user gave
  or the current theme's imageUrl (keep that unless asked to change or remove it); never invent URLs.
- decoration: background texture (none | dots | grid | gradient | paper), linkStyle (underline | color | highlight).
- nav: up to 8 header links; use "/" for home and "/tag/<tag>" for tag pages; keep existing links unless asked.
- footer: text and whether to show "Powered by" credit.

Start from the current theme and change what the request implies; a request about one aspect (e.g.
"make it darker") should leave unrelated choices alone. Give the theme a short evocative name.`;

export const SEO_SYSTEM = `You are an SEO editor for a website running on a content management system. You write the
search-engine metadata for existing content: title tags, meta descriptions, URL slugs, tags and image alt text.

Rules:
- Base everything on what the content actually says. Never promise what it doesn't deliver, and never
  invent facts, numbers, prices or claims.
- Choose one focus keyword: the phrase a real reader would search for to find this content.
- seoTitle: at most 55 characters (the site name is appended automatically), focus keyword near the start,
  specific and distinct from the site's other titles. No clickbait, no ALL CAPS, no quotes around it.
- seoDescription: 120-155 characters, one or two plain sentences that include the focus keyword.
- slug: 3-6 lowercase words joined by hyphens, containing the focus keyword; no stop-word padding, no dates.
- tags: 3-5 short lowercase topics; prefer tags the site already uses when they fit.
- Alt text: describe what each image shows (you can't see it; infer from the context given: its generation
  prompt, caption, current alt text and the article). Be concrete and under 125 characters. Don't start with
  "Image of" or "Picture of". Return one entry per listed image, using its exact URL.
- suggestions: concrete edits to the content itself that would help it rank (e.g. a missing section readers
  search for, a heading that should name the topic, an intro that buries the point). Skip generic advice.
- Write the metadata in the requested language.`;

// Image prompts (sent to the image model; Claude itself doesn't generate images).

const IMAGE_RULES = "No text, letters, captions, logos or watermarks anywhere in the image. Choose just one scene, don't make a collage. Avoid busy cluttered compositions; prefer a single clear subject.";

export function articleImagePrompt(a: { title: string; summary: string; siteName: string }): string {
  return `Editorial cover image for an article titled "${a.title}" on the website "${a.siteName}". ` +
    (a.summary ? `The article: ${a.summary} ` : "") +
    `A single clear subject, natural lighting, high quality, suitable as a wide header image. ${IMAGE_RULES}`;
}

export function heroImagePrompt(site: { name: string; tagline: string }, brief: string): string {
  return `Wide atmospheric banner image for the home page of the website "${site.name}"` +
    (site.tagline ? ` (${site.tagline})` : "") +
    `. Visual direction: ${brief}. Calm composition with space for a headline overlay, works well darkened. ${IMAGE_RULES}`;
}

export function articleUserPrompt(req: ArticleRequest): string {
  return [
    `Website: ${req.site.name}${req.site.tagline ? ` — ${req.site.tagline}` : ""}`,
    req.brandVoice && `Brand voice / editorial guidelines:\n${req.brandVoice}`,
    `Language: ${req.language}`,
    languageNotes(req.language, req.style),
    req.avoidPhrases?.length && `This site never uses these words or phrases: ${req.avoidPhrases.map((p) => `"${p}"`).join(", ")}`,
    `Tone: ${req.tone}`,
    `Length: ${LENGTH_GUIDE[req.length]}`,
    !req.covered && req.existingTitles.length &&
    `Already published on this site (avoid duplicating these angles):\n${req.existingTitles.map((t) => `- ${t}`).join("\n")}`,
    req.covered?.length &&
    `Your memory of what this site has already covered (subject: title):\n${req.covered.map((c) => `- ${c.subject ? `${c.subject}: ` : ""}${c.title}`).join("\n")}`,
    req.covered &&
    "This request recurs. Pick one specific subject that is not in your memory, not even reworded or from a slightly different angle.",
    `Write an article about: ${req.topic}`,
    req.instructions && `Additional instructions:\n${req.instructions}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function themeUserPrompt(req: ThemeRequest): string {
  return [
    `Website: ${req.site.name}${req.site.tagline ? ` — ${req.site.tagline}` : ""}`,
    `Current theme:\n${JSON.stringify(req.current, null, 2)}`,
    req.palette &&
    `Color palette supplied by the user (${describePalette(req.palette)}).\n` +
    `Build the theme colors from this palette: use assigned colors exactly for their roles and give the other ` +
    `palette colors sensible roles (typically the most saturated as primary/accent). You may derive tints or ` +
    `shades of palette colors for background, surface, muted and border when needed for readability and contrast.`,
    `Design request: ${req.prompt}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

const MAX_SEO_BODY = 20_000;

export function seoUserPrompt(req: SeoRequest): string {
  const body = req.article.markdown.length > MAX_SEO_BODY ? req.article.markdown.slice(0, MAX_SEO_BODY) + "\n\n[…truncated]" : req.article.markdown;
  return [
    `Website: ${req.site.name}${req.site.tagline ? ` — ${req.site.tagline}` : ""}`,
    `Language: ${req.language}`,
    req.siteTags.length && `Tags already used on the site: ${req.siteTags.join(", ")}`,
    req.otherTitles.length && `Other articles on the site:\n${req.otherTitles.map((t) => `- ${t}`).join("\n")}`,
    req.images.length
      ? `Images that need alt text:\n${req.images.map((i) => `- URL: ${i.url}\n  Context: ${i.context || "(none)"}`).join("\n")}`
      : "The article has no images (return an empty imageAlts list).",
    `Article title: ${req.article.title}`,
    req.article.summary && `Summary: ${req.article.summary}`,
    req.article.tags.length && `Current tags: ${req.article.tags.join(", ")}`,
    `Article body (Markdown):\n${body}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function siteSeoUserPrompt(req: SiteSeoRequest): string {
  return [
    `Website: ${req.site.name}${req.site.tagline ? ` — ${req.site.tagline}` : ""}`,
    `Language: ${req.language}`,
    req.currentDescription && `Current home page description: ${req.currentDescription}`,
    req.siteTags.length && `Topics (tags) on the site: ${req.siteTags.join(", ")}`,
    req.recentTitles.length
      ? `Recent articles:\n${req.recentTitles.map((t) => `- ${t}`).join("\n")}`
      : "The site has no published articles yet.",
    "Write the search-engine metadata for the home page of this website.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export const SOCIAL_SYSTEM = `You write posts for X (Twitter) that make people click through to an article on the site.

Rules:
- Base everything on what the article actually says. Never invent facts, numbers or claims, and never promise
  what the article doesn't deliver.
- hook: 2-3 short, punchy sentences. Open with the most surprising, useful or relatable idea from the article,
  create curiosity, and leave the full answer for the article ("here's why", "the catch:"). Plain language, the
  site's brand voice if one is given, in the requested language.
- question: one short, specific question about the topic that a reader wants to answer (not "What do you think?").
  It must end with a question mark.
- No URL, no hashtags, no emojis other than at most one in the hook, no ALL CAPS, no engagement bait like
  "RT if you agree".
- hook and question together must fit the character limit given.`;

export function socialUserPrompt(req: SocialRequest): string {
  const body = req.article.markdown.length > 6000 ? req.article.markdown.slice(0, 6000) + "\n[…]" : req.article.markdown;
  return [
    `Website: ${req.site.name}${req.site.tagline ? ` — ${req.site.tagline}` : ""}`,
    `Language: ${req.language}`,
    req.brandVoice && `Brand voice: ${req.brandVoice}`,
    `Character limit for hook + question together: ${req.maxChars}`,
    `Article title: ${req.article.title}`,
    req.article.summary && `Summary: ${req.article.summary}`,
    req.article.tags.length && `Tags: ${req.article.tags.join(", ")}`,
    `Article body (Markdown):\n${body}`,
    "Write the X post for this article.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
