// Generators — (re)derive the tier-1 artifacts from record frontmatter alone
// (see docs/PLAN.md §2/§5). Nothing here reads a record's body: the manifest, the
// reverse indexes and the aggregate views are all pure functions of frontmatter.
//
// Two invariants everything below upholds:
//   • Deterministic — output depends only on the *set* of records, never on their
//     file order or the order they were passed in (records and tags are sorted).
//   • Idempotent — regenerating over an unchanged corpus reproduces byte-identical
//     files, so a regenerate is a no-op in the git diff when nothing changed.

import fs from "node:fs";
import path from "node:path";
import { CORPUS_LAYOUT, RECORD_EXT } from "./layout.js";
import type { Frontmatter, KnowledgeRecord } from "./schema.js";
import { RecordStore, type RecordStoreOptions } from "./RecordStore.js";
import { liveRecords } from "./supersede.js";

/** A generated file, keyed by its corpus-relative POSIX path. */
export interface GeneratedFile {
  /** Path relative to the corpus root, forward-slash separated. */
  readonly path: string;
  readonly content: string;
}

/** Records sorted by id (creation order) — the canonical order every artifact uses. */
export function byId(records: readonly KnowledgeRecord[]): KnowledgeRecord[] {
  return [...records].sort((a, b) => a.frontmatter.id.localeCompare(b.frontmatter.id));
}

/** Distinct, sorted tag list — canonicalises display order regardless of author order. */
export function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

/** Make a value safe to place inside a single markdown table cell. */
export function cell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

/** Make a value safe to place on a single markdown line (collapse newlines). */
export function oneLine(value: string): string {
  return value.replace(/\r?\n/g, " ").trim();
}

/**
 * Group records by a repeated frontmatter field (e.g. each record's `repos`),
 * returning a Map keyed by the distinct field value with records sorted by id.
 */
function groupByField(
  records: readonly KnowledgeRecord[],
  field: (fm: Frontmatter) => readonly string[],
): Map<string, KnowledgeRecord[]> {
  const groups = new Map<string, KnowledgeRecord[]>();
  for (const record of byId(records)) {
    for (const key of sortedUnique(field(record.frontmatter))) {
      const bucket = groups.get(key);
      if (bucket) bucket.push(record);
      else groups.set(key, [record]);
    }
  }
  return groups;
}

/** Sorted `[key, records]` pairs — deterministic iteration over a group map. */
function sortedGroups(
  groups: Map<string, KnowledgeRecord[]>,
): Array<[string, KnowledgeRecord[]]> {
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

// ── manifest ────────────────────────────────────────────────────────────────

/** The manifest: a header table plus exactly one row per live record (sorted by id). */
export function generateManifest(records: readonly KnowledgeRecord[]): string {
  const live = liveRecords(records);
  const header = [
    "# Manifest",
    "",
    "One line per record. Derived from record frontmatter — do not edit by hand.",
    "",
    "| id | kind | trust | title | repos | concepts | capabilities |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  const rows = byId(live).map((r) => {
    const fm = r.frontmatter;
    return `| \`${fm.id}\` | ${fm.kind} | ${fm.trust} | ${cell(fm.title)} | ${cell(
      sortedUnique(fm.repos).join(", "),
    )} | ${cell(sortedUnique(fm.concepts).join(", "))} | ${cell(
      sortedUnique(fm.capabilities).join(", "),
    )} |`;
  });
  return `${[...header, ...rows].join("\n")}\n`;
}

// ── reverse indexes ───────────────────────────────────────────────────────────

/** Render a reverse index: `## <key>` sections, each listing its records by id. */
function renderReverseIndex(
  heading: string,
  emptyKeyNote: string,
  groups: Map<string, KnowledgeRecord[]>,
): string {
  const lines: string[] = [
    `# ${heading}`,
    "",
    "Derived from record frontmatter — do not edit by hand.",
    "",
  ];
  const entries = sortedGroups(groups);
  if (entries.length === 0) {
    lines.push(`_${emptyKeyNote}_`, "");
    return lines.join("\n");
  }
  for (const [key, records] of entries) {
    lines.push(`## ${key}`, "");
    for (const r of records) {
      lines.push(
        `- \`${r.frontmatter.id}\` — ${oneLine(r.frontmatter.title)} (${
          r.frontmatter.kind
        }, ${r.frontmatter.trust})`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

export function generateRepoIndex(records: readonly KnowledgeRecord[]): string {
  return renderReverseIndex(
    "Index — by repo",
    "No records yet.",
    groupByField(liveRecords(records), (fm) => fm.repos),
  );
}

export function generateConceptIndex(records: readonly KnowledgeRecord[]): string {
  return renderReverseIndex(
    "Index — by concept",
    "No records yet.",
    groupByField(liveRecords(records), (fm) => fm.concepts),
  );
}

export function generateCapabilityIndex(records: readonly KnowledgeRecord[]): string {
  return renderReverseIndex(
    "Index — by capability",
    "No records yet.",
    groupByField(liveRecords(records), (fm) => fm.capabilities),
  );
}

// ── aggregate views ───────────────────────────────────────────────────────────

/**
 * One aggregate view file: a header followed by a section per record (sorted by
 * id) summarising its frontmatter — the tier-1 slice a reader gets for "everything
 * about this repo/concept" without opening each record.
 */
function renderView(
  kind: "Repo" | "Concept",
  key: string,
  records: readonly KnowledgeRecord[],
): string {
  const lines: string[] = [
    `# ${kind}: ${key}`,
    "",
    `${records.length} record${records.length === 1 ? "" : "s"}. Derived from record frontmatter — do not edit by hand.`,
    "",
  ];
  for (const r of records) {
    const fm = r.frontmatter;
    lines.push(`## ${oneLine(fm.title)}`, "");
    lines.push(`- id: \`${fm.id}\``);
    lines.push(`- kind: ${fm.kind} · trust: ${fm.trust}`);
    lines.push(`- summary: ${oneLine(fm.summary)}`);
    lines.push(`- repos: ${sortedUnique(fm.repos).join(", ") || "—"}`);
    lines.push(`- concepts: ${sortedUnique(fm.concepts).join(", ") || "—"}`);
    lines.push(`- capabilities: ${sortedUnique(fm.capabilities).join(", ") || "—"}`);
    lines.push(`- citations: ${fm.citations.length}`);
    lines.push("");
  }
  return lines.join("\n");
}

// ── full artifact set ─────────────────────────────────────────────────────────

/**
 * Generate the complete derived artifact set — manifest, the three reverse indexes,
 * and every per-repo/per-concept view — as corpus-relative files. Pure: same record
 * set (in any order) yields the same files with byte-identical content.
 */
export function generateArtifacts(
  records: readonly KnowledgeRecord[],
): GeneratedFile[] {
  // Supersede is authoritative: derived artifacts describe only the live corpus.
  // The reverse-index/manifest helpers filter too, but the view loops below group
  // records directly, so filter once here and drive everything off the live set.
  const live = liveRecords(records);
  const files: GeneratedFile[] = [
    { path: CORPUS_LAYOUT.manifest, content: generateManifest(live) },
    { path: CORPUS_LAYOUT.byRepo, content: generateRepoIndex(live) },
    { path: CORPUS_LAYOUT.byConcept, content: generateConceptIndex(live) },
    { path: CORPUS_LAYOUT.byCapability, content: generateCapabilityIndex(live) },
  ];

  for (const [repo, group] of sortedGroups(groupByField(live, (fm) => fm.repos))) {
    files.push({
      path: `${CORPUS_LAYOUT.repoViews}/${keyFileName(repo)}`,
      content: renderView("Repo", repo, group),
    });
  }
  for (const [concept, group] of sortedGroups(
    groupByField(live, (fm) => fm.concepts),
  )) {
    files.push({
      path: `${CORPUS_LAYOUT.conceptViews}/${keyFileName(concept)}`,
      content: renderView("Concept", concept, group),
    });
  }

  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Filesystem-safe markdown filename for a grouping key (repo, concept, capability).
 * Concept/capability slugs are already kebab-case; repo names are simple identifiers
 * in practice, but any character outside `[A-Za-z0-9._-]` is replaced so the path is
 * always safe and deterministic. Shared with the structural curator's L2/L3 pages.
 */
export function keyFileName(key: string): string {
  const safe = key.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${safe}${RECORD_EXT}`;
}

/**
 * Regenerate the derived artifacts on disk under `root`: clears the previous
 * manifest/index/views (so a removed repo or concept leaves no stale file) and
 * writes the fresh set. Record files under `records/` are never touched.
 */
export function writeArtifacts(root: string, files: readonly GeneratedFile[]): void {
  for (const target of [CORPUS_LAYOUT.manifest, CORPUS_LAYOUT.index, CORPUS_LAYOUT.views]) {
    fs.rmSync(path.join(root, target), { recursive: true, force: true });
  }
  for (const file of files) {
    const full = path.join(root, file.path);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, file.content, "utf8");
  }
}

/**
 * Read every record under `root` and regenerate all derived artifacts on disk.
 * Convenience wrapper over {@link RecordStore.list}, {@link generateArtifacts} and
 * {@link writeArtifacts}.
 */
export function regenerateCorpus(
  root: string,
  opts: RecordStoreOptions = {},
): GeneratedFile[] {
  const files = generateArtifacts(new RecordStore(root, opts).list());
  writeArtifacts(root, files);
  return files;
}
