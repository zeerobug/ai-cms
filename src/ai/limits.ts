// Import-free: the admin bundle uses these too.

/** Longest prompt a person can give the AI (topics, instructions, briefs, editorial guidelines). */
export const MAX_PROMPT_LENGTH = 20_000;

/** One plain-text line standing for a Markdown prompt, for lists, tables and email subjects. */
export function promptSummary(markdown: string, max = 100): string {
  const line =
    markdown
      .split("\n")
      .map((l) =>
        l
          .replace(/^\s*(#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/, "")
          .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
          .replace(/\*\*|`/g, "")
          .trim(),
      )
      .find((l) => /[\p{L}\p{N}]/u.test(l)) ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}
