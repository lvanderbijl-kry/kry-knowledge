// Frontmatter derivation — pull a title and a one-line summary out of a plain
// markdown document that has no frontmatter yet (see docs/PLAN.md §9 Phase 1).
//
// The two source corpora (`children-research`, `kry-test-data-generator/knowledge`)
// are hand-written notes: a leading `# Heading` and a lead paragraph (often a
// blockquote). The importer retrofits frontmatter onto them; these helpers do the
// mechanical extraction so `sources.ts` only has to carry the *curated* bits
// (tier, controlled-vocab tags, aliases) rather than re-typing every title.

/** Longest summary we keep — enough to triage a doc, short enough for a manifest line. */
const MAX_SUMMARY = 280;

/** Strip inline markdown that shouldn't leak into a plain-text summary/title. */
function stripInline(text: string): string {
  return text
    .replace(/`([^`]*)`/g, "$1") // inline code
    .replace(/\*\*([^*]*)\*\*/g, "$1") // bold
    .replace(/\*([^*]*)\*/g, "$1") // italic
    .replace(/_([^_]*)_/g, "$1") // underscore italic
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // links → link text
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The title of a document: the text of its first ATX heading (`#`, `##`, …),
 * with markdown stripped. Falls back to a title-cased form of `fallback` (a
 * filename stem) when the document has no heading.
 */
export function deriveTitle(markdown: string, fallback: string): string {
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^#{1,6}\s+(.*\S)\s*$/.exec(line);
    if (heading) {
      const title = stripInline(heading[1]);
      if (title) return title;
    }
  }
  return titleCase(fallback);
}

/** `first-user-assumptions` → `First User Assumptions`. */
function titleCase(stem: string): string {
  return stem
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * A one-line summary: the first substantive block of prose after the title —
 * skipping the heading itself, horizontal rules and empty lines, and unwrapping a
 * leading blockquote (the source docs frequently open with a `>` scope note that
 * is the best available summary). Truncated to {@link MAX_SUMMARY} at a word
 * boundary. Returns the (title-derived) `fallback` if no prose is found, so the
 * schema's non-empty `summary` invariant always holds.
 */
export function deriveSummary(markdown: string, fallback: string): string {
  const lines = markdown.split(/\r?\n/);
  const collected: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (line === "") {
      if (collected.length > 0) break; // blank line ends the first paragraph
      continue;
    }
    if (/^#{1,6}\s/.test(line)) continue; // a heading (title or a later one) — skip
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) continue; // horizontal rule
    // Unwrap a blockquote marker but keep the text; tables/lists are poor summaries
    // but still better than nothing, so we accept whatever the first block is.
    collected.push(line.replace(/^>\s?/, ""));
  }

  const summary = stripInline(collected.join(" "));
  if (!summary) return fallback;
  return truncate(summary, MAX_SUMMARY);
}

/** Truncate to `max` chars at the last word boundary, appending an ellipsis. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  const base = lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${base.trimEnd()}…`;
}
