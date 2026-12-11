import type { CoveredSubject } from "../repo.js";

/** Words that don't tell two subjects apart. */
const STOP_WORDS = new Set("a an and the of to in on for with how your le la les un une des de du et".split(" "));

function words(text: string): Set<string> {
  return new Set(
    text
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w && !STOP_WORDS.has(w))
      // Crude singular, so "spice" and "spices" match.
      .map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w)),
  );
}

const numbers = (set: Set<string>) => [...set].filter((w) => /^\d+$/.test(w)).sort().join();

/** Share of words two sets have in common (0 to 1). "Part 2" is never the same as "part 3". */
function overlap(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size || numbers(a) !== numbers(b)) return 0;
  const common = [...a].filter((w) => b.has(w)).length;
  return common / (a.size + b.size - common);
}

/**
 * Safety net behind the prompt: the earlier article a draft repeats, if any. It only catches
 * near-identical wording; telling apart synonyms is left to the model, which sees the whole list.
 */
export function findRepeat(draft: CoveredSubject, covered: CoveredSubject[]): CoveredSubject | undefined {
  const subject = words(draft.subject);
  const title = words(draft.title);
  return covered.find((c) => overlap(subject, words(c.subject)) >= 0.8 || overlap(title, words(c.title)) === 1);
}
