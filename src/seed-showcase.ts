/**
 * The "showcase" demo site: a small coffee roaster's blog, set up like a customer on the
 * Growth plan, to show prospects what a finished site looks like. Called from seed.ts.
 */
import { markdownToBlocks } from "./content/blocks.js";
import type { Repo } from "./repo.js";
import { TenantSettingsSchema } from "./tenancy.js";
import { DEFAULT_THEME, normalizeTheme } from "./themes/spec.js";

export const SHOWCASE_SLUG = "showcase";

const THEME = normalizeTheme(
  {
    name: "Roastery",
    description: "Warm espresso browns and cream paper, serif headings, a magazine home page.",
    colors: {
      background: "#faf6f0",
      surface: "#ffffff",
      text: "#2b211b",
      muted: "#7a6a5e",
      primary: "#5b3a29",
      primaryText: "#fdf8f2",
      accent: "#c8813a",
      border: "#e8ddd0",
    },
    typography: {
      headingFont: "Fraunces",
      bodyFont: "DM Sans",
      baseSize: 18,
      scale: 1.3,
      headingWeight: 600,
      headingTransform: "none",
      lineHeight: 1.7,
    },
    shape: { radius: 10, cardStyle: "bordered", density: "comfortable" },
    layout: {
      maxWidth: 1080,
      header: "split",
      home: "magazine",
      columns: 3,
      article: "classic",
      showSummaries: true,
      showDates: true,
      showReadingTime: true,
    },
    hero: {
      enabled: true,
      title: "Small-batch coffee, roasted every Tuesday",
      subtitle: "Notes from our roastery in Lyon: brewing guides, the farms we buy from, and what's in the roaster this week.",
      style: "gradient",
      align: "left",
      ctaLabel: "Start with the brewing guides",
      ctaHref: "/tag/brewing",
      imageUrl: "",
    },
    decoration: { background: "paper", linkStyle: "underline" },
    nav: [
      { label: "Brewing", href: "/tag/brewing" },
      { label: "Origins", href: "/tag/origins" },
      { label: "Roastery", href: "/tag/roastery" },
    ],
    footer: { text: "Grain & Ember Roasters · 14 rue des Capucins, Lyon · Open Tuesday to Saturday", showPoweredBy: true },
  },
  DEFAULT_THEME,
);

type Seed = { title: string; summary: string; seoTitle: string; seoDescription: string; tags: string[]; daysAgo: number; body: string };

const ARTICLES: Seed[] = [
  {
    title: "Why your pour-over tastes sour (and the one change that fixes it)",
    summary: "Sour coffee is almost always under-extracted. Grind finer before you touch anything else.",
    seoTitle: "Sour pour-over coffee: causes and the fix",
    seoDescription: "Sour pour-over is under-extracted coffee. Here is how to fix it with grind size, water temperature and brew time, step by step.",
    tags: ["brewing", "guides"],
    daysAgo: 3,
    body: `If your pour-over tastes sharp, thin and a little like lemon juice, the beans are rarely the problem. The water simply didn't pull enough out of the coffee.

## Grind finer first

Change one thing at a time, and start with the grind. Go two clicks finer on a burr grinder and brew again with the same dose and water. Most sour cups are fixed right there.

A finer grind slows the water down and gives it more surface to work on. Your total brew time should land between 2:45 and 3:30 for a single cup.

## Then check your water

- **Temperature:** aim for 93 to 96 °C. Water straight off the boil and left for 30 seconds is close enough.
- **Ratio:** we use 15 g of coffee for 250 g of water. Weigh both; scoops lie.
- **Bloom:** pour twice the coffee's weight in water, wait 40 seconds, then carry on.

> [!TIP] Light roasts need hotter water than dark roasts. If you switched to one of our Ethiopian lots and everything went sour, that's why.

## When it's bitter instead

Bitter and dry is the opposite problem: over-extraction. Go coarser, and shorten the brew. Somewhere between the two is the cup you're after, and it moves a little with every new bag.`,
  },
  {
    title: "Meet the farm: Finca La Esperanza, Huila",
    summary: "Six years buying from the Rojas family, and why this year's lot is the best we've had.",
    seoTitle: "Finca La Esperanza, Huila: our Colombian coffee",
    seoDescription: "The story behind our Colombian coffee from Finca La Esperanza in Huila: the Rojas family, their washed process, and tasting notes for this year's lot.",
    tags: ["origins", "colombia"],
    daysAgo: 10,
    body: `We first tasted coffee from Finca La Esperanza in 2020, on a cupping table with forty other samples. It was the only one we went back to three times.

## The farm

The Rojas family farms 11 hectares at 1,750 metres near Pitalito, in Huila. They grow Caturra and Castillo under shade, pick only ripe cherries, and ferment for 36 hours before washing.

That long, cool fermentation is what gives this coffee its sweetness. Expect red apple, panela and a clean, cocoa finish.

## How we buy

We pay the family directly, above the Fair Trade minimum, and agree the price before harvest. This year we bought 30 bags of 35 kg, our largest order yet.

- 2020: 6 bags
- 2023: 18 bags
- 2026: 30 bags

## How to brew it

It is forgiving. It makes a round espresso and a sweet filter coffee. If you only own a French press, this is the bag to buy.`,
  },
  {
    title: "What actually happens inside the roaster",
    summary: "Twelve minutes, three stages and one crack: a plain-language tour of a roast.",
    seoTitle: "How coffee roasting works, minute by minute",
    seoDescription: "A plain-language tour of a coffee roast: drying, browning and development, first crack, and how roast length shapes the flavour in your cup.",
    tags: ["roastery"],
    daysAgo: 18,
    body: `Every Tuesday morning we roast around 120 kg of coffee, 15 kg at a time. Each batch takes about twelve minutes, and every one of them is a little different.

## Drying (0 to 5 minutes)

Green coffee is about 11% water. The first stage drives that off. The beans go from green to yellow and smell like hay and fresh bread.

## Browning (5 to 9 minutes)

Sugars and amino acids start to react. This is where most of the flavour is made, and where we decide how sweet the coffee will be. Slow this stage down and you get more body; rush it and you get brightness.

## First crack and development (9 to 12 minutes)

The beans pop, a bit like popcorn. Everything after that sound is "development". For filter roasts we stop about 90 seconds later. For espresso we go a little longer.

1. Drop the beans into the cooling tray
2. Stir until they're at room temperature, about 4 minutes
3. Rest them 3 days before we ship

> [!NOTE] Every roast is logged, so if a bag tastes different from the last one, ask us. We can tell you exactly why.`,
  },
  {
    title: "How to store coffee beans so they stay fresh",
    summary: "Airtight, dark, room temperature, and never the fridge.",
    seoTitle: "How to store coffee beans: a simple guide",
    seoDescription: "Keep coffee beans fresh for longer: airtight containers, away from light and heat, no fridge, and when freezing actually makes sense.",
    tags: ["brewing", "guides"],
    daysAgo: 27,
    body: `Coffee is at its best between one and four weeks after roasting. Storage won't stop it ageing, but it can stop it ageing fast.

## The short version

- Keep beans in the bag they came in, with the valve, and squeeze the air out.
- Store it in a cupboard, away from the oven and the window.
- Grind just before you brew.

## Skip the fridge

The fridge is humid and full of smells, and coffee absorbs both. Every time you take the bag out, water condenses on the beans.

## When freezing makes sense

If you bought more than you'll drink in a month, split it into weekly portions, seal each one and freeze it. Thaw a portion fully before opening it, and never refreeze.`,
  },
];

/** Creates the showcase tenant if it doesn't exist. Returns true when it was created. */
export function seedShowcase(repo: Repo, ownerId: number): boolean {
  if (repo.tenantBySlug(SHOWCASE_SLUG)) return false;
  const t = repo.createTenant({
    slug: SHOWCASE_SLUG,
    name: "Grain & Ember Roasters",
    tagline: "Small-batch coffee from Lyon",
    ownerId,
  });
  // Growth plan preset: 20 AI articles, 60 images and 200 SEO jobs a month; AI articles wait for review.
  repo.updateTenant(t.id, {
    name: t.name,
    tagline: t.tagline,
    domain: null,
    settings: TenantSettingsSchema.parse({
      ai: {
        articles: {
          monthlyLimit: 20,
          defaultTone: "warm, practical and specific",
          brandVoice:
            "We are a small roastery in Lyon. Write like a roaster talking to a customer across the counter: concrete numbers, short sentences, no hype, no jargon without explaining it.",
        },
        images: { monthlyLimit: 60 },
        seo: { monthlyLimit: 200 },
      },
      seo: {
        description:
          "Brewing guides, farm stories and roasting notes from Grain & Ember, a small-batch coffee roaster in Lyon.",
      },
    }),
  });
  const themeId = repo.createTheme(t.id, THEME, "manual");
  repo.activateTheme(t.id, themeId);

  for (const a of ARTICLES) {
    const id = repo.createArticle(t.id, {
      title: a.title,
      summary: a.summary,
      seoTitle: a.seoTitle,
      seoDescription: a.seoDescription,
      tags: a.tags,
      status: "published",
      source: "human",
      authorId: ownerId,
      blocks: markdownToBlocks(a.body),
    });
    // Spread the publication dates so the site reads like one that has been running for a month.
    repo.db
      .prepare("UPDATE articles SET published_at = datetime('now', ?), created_at = datetime('now', ?) WHERE tenant_id = ? AND id = ?")
      .run(`-${a.daysAgo} days`, `-${a.daysAgo} days`, t.id, id);
  }
  return true;
}
