// Structural curator — the deterministic (no-LLM) tier that compiles the append-only
// records into a tiered retrieval surface (see docs/PLAN.md, epic #1 "Design decisions
// (v2)"). It sits on top of the same deterministic primitives as `generators.ts` and
// upholds the same two invariants:
//
//   • Deterministic — output depends only on the *set* of live records and the
//     `asOf` reference date, never on file/argument order (records + tags are sorted).
//   • Idempotent — recompiling the same inputs reproduces byte-identical files.
//
// The compiled tier has three altitudes:
//
//   • L1 — the index: one scannable row per compiled page, carrying staleness and
//     size-split flags so a reader can triage without opening a page.
//   • L2 — one card per *service*, from records whose `repos` names a single repo. A
//     service whose live records carry ≥2 concept-scoped `synthesis` records (the
//     LLM curator's chunk K4 output — see epic #63) splits within-tier into one
//     `service/concept` sub-page per concept, with the parent's page rewritten as a
//     wikilinked index over them. See "split-acting" below.
//   • L3 — one trace per *cross-cutting feature* (capability), from records whose
//     `repos` spans multiple services.
//
// Altitude is **curator-assigned** from a record's `repos` scope — records never set
// it (that is the `kind` axis, which is orthogonal).
//
// Split-flagging vs. split-acting — two distinct mechanisms:
//   • Flagging is mechanical and always on: an over-threshold page gets a
//     suggested-seams note in the L1 index, derived purely from its records'
//     `concepts` tags. The curator never splits on size alone.
//   • Acting on a flag — actually compiling `service/concept` sub-pages plus a
//     wikilinked parent index — only happens once the records-only, LLM-backed
//     `curate-knowledge` skill has written concept-scoped `synthesis` records along
//     those seams (deferred; see epic #63, chunk K4). This module reacts to that
//     signal in the live record set; it does not decide when to split on its own.

import fs from "node:fs";
import nodePath from "node:path";
import type { KnowledgeRecord } from "./schema.js";
import { liveRecords } from "./supersede.js";
import {
  byId,
  cell,
  keyFileName,
  oneLine,
  sortedUnique,
  type GeneratedFile,
} from "./generators.js";
import { RecordStore, type RecordStoreOptions } from "./RecordStore.js";
import { CORPUS_LAYOUT } from "./layout.js";

/** A compiled page's altitude. L1 is the index itself, not a per-page altitude. */
export type Altitude = "L2" | "L3";

/**
 * Per-altitude TTL, in months, applied to the newest contributing record's
 * `last_verified` to derive a page's `stale_after`. L3 traces span services and drift
 * faster than a single-service L2 card, so they expire sooner.
 */
export const DEFAULT_TTL_MONTHS: Readonly<Record<Altitude, number>> = {
  L2: 6,
  L3: 3,
};

/**
 * A compiled page longer than this many lines is *flagged* for a split in the L1 index
 * (with suggested seams) — never split automatically. ~120 lines is roughly a screenful
 * past which a page stops being scannable.
 */
export const DEFAULT_SPLIT_THRESHOLD_LINES = 120;

/** Curator inputs the caller must (or may) supply. */
export interface CuratorConfig {
  /**
   * The reference "today" (ISO `YYYY-MM-DD`) staleness is measured against. Injected
   * rather than read from the clock so a compile is reproducible: the same records and
   * the same `asOf` always yield byte-identical pages.
   */
  readonly asOf: string;
  /** Override the per-altitude TTL months; defaults to {@link DEFAULT_TTL_MONTHS}. */
  readonly ttlMonths?: Partial<Record<Altitude, number>>;
  /** Override the split-flag threshold; defaults to {@link DEFAULT_SPLIT_THRESHOLD_LINES}. */
  readonly splitThresholdLines?: number;
}

interface ResolvedConfig {
  readonly asOf: string;
  readonly ttlMonths: Readonly<Record<Altitude, number>>;
  readonly splitThresholdLines: number;
}

function resolveConfig(config: CuratorConfig): ResolvedConfig {
  return {
    asOf: config.asOf,
    ttlMonths: { ...DEFAULT_TTL_MONTHS, ...config.ttlMonths },
    splitThresholdLines: config.splitThresholdLines ?? DEFAULT_SPLIT_THRESHOLD_LINES,
  };
}

/** A single compiled page plus the derived metadata surfaced in the L1 index. */
export interface CompiledPage {
  readonly altitude: Altitude;
  /**
   * The grouping key: the service repo (L2 — or `service/concept` once that service
   * has split), or the capability/feature (L3).
   */
  readonly key: string;
  /** Corpus-relative POSIX path this page is written to. */
  readonly path: string;
  /** Contributing live records, sorted by id. */
  readonly records: readonly KnowledgeRecord[];
  /** Newest `last_verified` among contributing records — the TTL anchor. */
  readonly lastVerified: string;
  /** `last_verified` + the altitude's TTL. Deterministic; independent of `asOf`. */
  readonly staleAfter: string;
  /** Whether `asOf` is past `stale_after`. */
  readonly stale: boolean;
  /** Rendered line count, used for the split flag. */
  readonly lineCount: number;
  /** Whether the page exceeds the split threshold. */
  readonly overThreshold: boolean;
  /** Suggested sub-concept seams (distinct concepts on the page) for a future split. */
  readonly seams: readonly string[];
  /** The rendered markdown page. */
  readonly content: string;
}

// ── date arithmetic ───────────────────────────────────────────────────────────

/**
 * Add whole months to an ISO date, clamping the day to the target month's length
 * (2026-08-31 + 6mo → 2027-02-28). UTC-only so the result never depends on the host
 * timezone. Both inputs and output are `YYYY-MM-DD`.
 */
export function addMonths(iso: string, months: number): string {
  const [year, month, day] = iso.split("-").map(Number);
  // Day 0 of (targetMonth + 1) is the last day of the target month — clamp onto it.
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  const clamped = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(day, lastDay)),
  );
  return clamped.toISOString().slice(0, 10);
}

/** Count rendered lines, ignoring a single trailing newline. */
function countLines(content: string): number {
  if (content.length === 0) return 0;
  return content.replace(/\n$/, "").split("\n").length;
}

// ── bucketing ─────────────────────────────────────────────────────────────────

function push<T>(groups: Map<string, T[]>, key: string, value: T): void {
  const bucket = groups.get(key);
  if (bucket) bucket.push(value);
  else groups.set(key, [value]);
}

/** Sorted `[key, value]` pairs — deterministic iteration over any bucket map. */
function sortedEntries<T>(groups: Map<string, T[]>): Array<[string, T[]]> {
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Bucket live records into L2 (single-repo → per-service) and L3 (multi-repo →
 * per-capability) groups. A record's altitude follows purely from its `repos` scope:
 *
 *   • `repos.length === 1` → one L2 card, keyed by that repo.
 *   • `repos.length  >  1` → one L3 trace per `capabilities` entry (the cross-cutting
 *     feature the record documents). A multi-repo record with no capabilities has no
 *     feature to file under and is not compiled into L3.
 *   • `repos.length === 0` → no service scope, so no page.
 */
function bucketRecords(
  live: readonly KnowledgeRecord[],
): { l2: Map<string, KnowledgeRecord[]>; l3: Map<string, KnowledgeRecord[]> } {
  const l2 = new Map<string, KnowledgeRecord[]>();
  const l3 = new Map<string, KnowledgeRecord[]>();
  for (const record of byId(live)) {
    const repos = sortedUnique(record.frontmatter.repos);
    if (repos.length === 1) {
      push(l2, repos[0], record);
    } else if (repos.length > 1) {
      for (const capability of sortedUnique(record.frontmatter.capabilities)) {
        push(l3, capability, record);
      }
    }
  }
  return { l2, l3 };
}

// ── split-acting (service/concept sub-pages) ───────────────────────────────────

/**
 * Distinct concepts named by a service's live records carry too little signal on
 * their own — a page split needs more than one seam to separate along. Below this,
 * a single concept-scoped digest is compiled as a normal, unsplit L2 page.
 */
const MIN_SPLIT_CONCEPTS = 2;

/**
 * A record the (deferred) LLM curator writes to enact a split (epic #63, chunk K4):
 * a `synthesis` digest scoped to exactly one concept. This is deliberately narrower
 * than "has a `concepts` tag" — an ordinary single-concept record is common and must
 * not, on its own, trigger a split (see {@link MIN_SPLIT_CONCEPTS}).
 */
function isConceptScopedSynthesis(record: KnowledgeRecord): boolean {
  return record.frontmatter.kind === "synthesis" && record.frontmatter.concepts.length === 1;
}

/** Distinct concepts a service's concept-scoped synthesis records name. */
function splitConcepts(group: readonly KnowledgeRecord[]): string[] {
  return sortedUnique(group.filter(isConceptScopedSynthesis).map((r) => r.frontmatter.concepts[0]));
}

/**
 * Fan a splitting service's *entire* live record group out over `concepts` (mirrors
 * the L3 fan-out over `capabilities`): every record — not just the concept-scoped
 * synthesis ones that triggered the split — contributes to each concept sub-page it
 * tags. A record with no concepts has no sub-page to join and drops out of L2 for as
 * long as its service stays split.
 */
function fanOutByConcept(group: readonly KnowledgeRecord[]): Map<string, KnowledgeRecord[]> {
  const groups = new Map<string, KnowledgeRecord[]>();
  for (const record of byId(group)) {
    for (const concept of sortedUnique(record.frontmatter.concepts)) {
      push(groups, concept, record);
    }
  }
  return groups;
}

// ── page rendering ──────────────────────────────────────────────────────────────

function newestLastVerified(records: readonly KnowledgeRecord[]): string {
  // ISO dates sort lexically, so the max string is the newest date.
  return records.reduce(
    (max, r) => (r.frontmatter.last_verified > max ? r.frontmatter.last_verified : max),
    records[0].frontmatter.last_verified,
  );
}

function renderPage(
  altitude: Altitude,
  key: string,
  records: readonly KnowledgeRecord[],
  meta: { lastVerified: string; staleAfter: string; stale: boolean },
): string {
  const status = meta.stale ? "STALE" : "current";
  const lines: string[] = [
    `# ${altitude}: ${key}`,
    "",
    `${records.length} record${records.length === 1 ? "" : "s"}. Compiled from record frontmatter — do not edit by hand.`,
    `last_verified: ${meta.lastVerified} · stale_after: ${meta.staleAfter} · status: ${status}`,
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
    lines.push(`- last_verified: ${fm.last_verified}`);
    lines.push(`- citations: ${fm.citations.length}`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function buildPage(
  altitude: Altitude,
  key: string,
  group: readonly KnowledgeRecord[],
  config: ResolvedConfig,
): CompiledPage {
  const records = byId(group);
  const lastVerified = newestLastVerified(records);
  const staleAfter = addMonths(lastVerified, config.ttlMonths[altitude]);
  const stale = config.asOf > staleAfter;
  const seams = sortedUnique(records.flatMap((r) => r.frontmatter.concepts));
  const dir = altitude === "L2" ? CORPUS_LAYOUT.compiledL2 : CORPUS_LAYOUT.compiledL3;
  const path = `${dir}/${keyFileName(key)}`;
  const content = renderPage(altitude, key, records, { lastVerified, staleAfter, stale });
  const lineCount = countLines(content);

  return {
    altitude,
    key,
    path,
    records,
    lastVerified,
    staleAfter,
    stale,
    lineCount,
    overThreshold: lineCount > config.splitThresholdLines,
    seams,
    content,
  };
}

/**
 * Compile the live records into the ordered list of L2 then L3 pages (each altitude
 * sorted by key; a split service's sub-pages sort together, keyed `service/concept`).
 * Superseded records are excluded — the compiled tier presents only the current
 * corpus. A service's parent index (when it has split) is not a page in its own
 * right — see {@link curate}, which renders it from these sub-pages.
 */
export function compilePages(
  records: readonly KnowledgeRecord[],
  config: CuratorConfig,
): CompiledPage[] {
  const resolved = resolveConfig(config);
  const { l2, l3 } = bucketRecords(liveRecords(records));
  const pages: CompiledPage[] = [];
  for (const [repo, group] of sortedEntries(l2)) {
    const seams = splitConcepts(group);
    if (seams.length >= MIN_SPLIT_CONCEPTS) {
      for (const [concept, subGroup] of sortedEntries(fanOutByConcept(group))) {
        pages.push(buildPage("L2", `${repo}/${concept}`, subGroup, resolved));
      }
    } else {
      pages.push(buildPage("L2", repo, group, resolved));
    }
  }
  for (const [key, group] of sortedEntries(l3)) pages.push(buildPage("L3", key, group, resolved));
  return pages;
}

// ── L1 index ────────────────────────────────────────────────────────────────────

/** The split-flag cell for a page: the size + suggested seams, or `—` when under threshold. */
function splitFlag(page: CompiledPage): string {
  if (!page.overThreshold) return "—";
  const seams = page.seams.length > 0 ? page.seams.join(", ") : "—";
  return `over: ${page.lineCount} lines → seams: ${cell(seams)}`;
}

/**
 * Render the L1 index: one row per compiled page, carrying the staleness and split
 * flags so a reader can triage the whole surface at a glance. `as_of` is recorded so a
 * stale marking is interpretable against the date it was computed for.
 */
export function renderCompiledIndex(pages: readonly CompiledPage[], config: CuratorConfig): string {
  const { asOf } = resolveConfig(config);
  const header = [
    "# Compiled index (L1)",
    "",
    `as_of: ${asOf} · ${pages.length} page${pages.length === 1 ? "" : "s"}. Compiled from record frontmatter — do not edit by hand.`,
    "",
    "| altitude | page | records | last_verified | stale_after | status | split |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  const rows = pages.map((page) => {
    // Link is relative to compiled/index.md, so drop the shared `compiled/` prefix.
    const rel = page.path.slice(`${CORPUS_LAYOUT.compiled}/`.length);
    return `| ${page.altitude} | [\`${cell(page.key)}\`](${rel}) | ${page.records.length} | ${page.lastVerified} | ${page.staleAfter} | ${page.stale ? "STALE" : "current"} | ${splitFlag(page)} |`;
  });
  return `${[...header, ...rows].join("\n")}\n`;
}

// ── split-acting parent index ──────────────────────────────────────────────────

/**
 * Render a split service's parent page as a wikilinked index over its
 * `service/concept` sub-pages. This replaces the plain L2 card that would otherwise
 * live at the same path — the curator never emits both for one service.
 */
function renderParentIndex(repo: string, subPages: readonly CompiledPage[]): string {
  const lines: string[] = [
    `# L2 index: ${repo}`,
    "",
    `Split into ${subPages.length} concept-scoped page${
      subPages.length === 1 ? "" : "s"
    }. Compiled from record frontmatter — do not edit by hand.`,
    "",
  ];
  for (const page of subPages) {
    // Sub-pages live alongside the parent under compiled/l2/, so the link is just the filename.
    const rel = page.path.slice(`${CORPUS_LAYOUT.compiledL2}/`.length);
    lines.push(
      `- [[${page.key}]] — [\`${cell(page.key)}\`](${rel}) · ${page.records.length} record${
        page.records.length === 1 ? "" : "s"
      } · ${page.stale ? "STALE" : "current"}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Group a compiled page list's split-service sub-pages back under their parent repo.
 * A key is a sub-page key exactly when it contains `/` — only `service/concept` keys
 * ever do, since repo and capability keys are plain slugs.
 */
function splitParents(pages: readonly CompiledPage[]): Array<[string, CompiledPage[]]> {
  const groups = new Map<string, CompiledPage[]>();
  for (const page of pages) {
    if (page.altitude !== "L2") continue;
    const slash = page.key.indexOf("/");
    if (slash === -1) continue;
    push(groups, page.key.slice(0, slash), page);
  }
  return sortedEntries(groups);
}

// ── full compiled set ─────────────────────────────────────────────────────────

/**
 * Compile the complete tier — the L1 index, every L2 card/sub-page and L3 trace,
 * plus a wikilinked parent index for each split service — as corpus-relative files,
 * sorted by path. Pure: the same records (in any order) and the same `asOf` yield
 * files with byte-identical content.
 */
export function curate(
  records: readonly KnowledgeRecord[],
  config: CuratorConfig,
): GeneratedFile[] {
  const pages = compilePages(records, config);
  const files: GeneratedFile[] = pages.map((page) => ({ path: page.path, content: page.content }));
  files.push({ path: CORPUS_LAYOUT.compiledIndex, content: renderCompiledIndex(pages, config) });
  for (const [repo, subPages] of splitParents(pages)) {
    files.push({
      path: `${CORPUS_LAYOUT.compiledL2}/${keyFileName(repo)}`,
      content: renderParentIndex(repo, subPages),
    });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

// ── on-disk compilation ───────────────────────────────────────────────────────

/**
 * (Re)write the compiled tier under `root`: clears the previous `compiled/` tree (so a
 * removed service or feature leaves no stale page) and writes the fresh set. Record
 * files under `records/` are never touched.
 */
export function writeCompiled(root: string, files: readonly GeneratedFile[]): void {
  fs.rmSync(nodePath.join(root, CORPUS_LAYOUT.compiled), { recursive: true, force: true });
  for (const file of files) {
    const full = nodePath.join(root, file.path);
    fs.mkdirSync(nodePath.dirname(full), { recursive: true });
    fs.writeFileSync(full, file.content, "utf8");
  }
}

/**
 * Read every record under `root` and recompile the tiered surface on disk. Convenience
 * wrapper over {@link RecordStore.list}, {@link curate} and {@link writeCompiled}.
 */
export function regenerateCompiled(
  root: string,
  config: CuratorConfig,
  opts: RecordStoreOptions = {},
): GeneratedFile[] {
  const files = curate(new RecordStore(root, opts).list(), config);
  writeCompiled(root, files);
  return files;
}
