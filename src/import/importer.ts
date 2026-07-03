// Importer — retrofit frontmatter onto the two seed corpora and turn them into
// validated knowledge records (see docs/PLAN.md §9 Phase 1).
//
// For each source markdown file we:
//   • derive title + summary mechanically (frontmatter.ts),
//   • pull the curated kind / trust / vocab tags / aliases from the source manifest
//     (sources.ts),
//   • assemble a full frontmatter block, validate it against the schema *and* the
//     controlled vocabulary (so a bad tag fails the import), and
//   • keep the original markdown verbatim as the record body (so FTS can search it).
//
// Ids are assigned deterministically (fixed clock + rng, records processed in a
// stable order) so re-running the import reproduces byte-identical records — the
// eval and any committed corpus diff stay stable run to run.

import fs from "node:fs";
import path from "node:path";
import { CORPUS_LAYOUT, RECORD_EXT } from "../corpus/layout.js";
import {
  frontmatterSchema,
  serializeRecord,
  RecordParseError,
  type Frontmatter,
  type KnowledgeRecord,
} from "../corpus/schema.js";
import { generateArtifacts, writeArtifacts, type GeneratedFile } from "../corpus/generators.js";
import { curate, writeCompiled } from "../corpus/curator.js";
import { Vocabulary } from "../corpus/Vocabulary.js";
import { monotonicUlidFactory } from "../corpus/ulid.js";
import { deriveSummary, deriveTitle } from "./frontmatter.js";
import { SOURCE_CORPORA, type DocMeta, type SourceCorpus } from "./sources.js";

/** Attribution for seed imports — a stable identity, not a personal address. */
export const IMPORT_AUTHOR = "knowledge-seed-import";

/** Fixed capture/verify date stamped on every imported record (keeps ids/report stable). */
export const IMPORT_DATE = "2026-07-02";

// A fixed millisecond timestamp for the deterministic ULID clock. Its exact value
// is irrelevant — it only needs to be constant so ids reproduce across runs.
const FIXED_ULID_MS = Date.parse(`${IMPORT_DATE}T00:00:00.000Z`);

/** One record's provenance, retained for the eval report and warnings. */
export interface ImportedRecord {
  readonly record: KnowledgeRecord;
  /** `<corpus>/<relpath>` the record was imported from. */
  readonly source: string;
}

export interface ImportWarning {
  readonly source: string;
  readonly message: string;
}

export interface ImportResult {
  readonly imported: ImportedRecord[];
  readonly warnings: ImportWarning[];
  /** Per-corpus file counts, for the CLI/report summary. */
  readonly stats: Array<{ corpus: string; files: number }>;
}

export interface ImportOptions {
  /** Corpora to import. Defaults to the two seed corpora (sources.ts). */
  readonly corpora?: readonly SourceCorpus[];
  /** Vocabulary tags are validated against. Defaults to the bundled seed glossary. */
  readonly vocabulary?: Vocabulary;
}

/** Recursively list `.md` files under `dir`, as POSIX paths relative to `dir`, sorted. */
function listMarkdown(dir: string): string[] {
  const entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(RECORD_EXT))
    .map((e) => {
      const abs = path.join(e.parentPath, e.name);
      return path.relative(dir, abs).split(path.sep).join("/");
    })
    .sort((a, b) => a.localeCompare(b));
}

/** Distinct, order-preserving. */
function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** Build one record's frontmatter from the source file and its curated meta. */
function buildFrontmatter(
  id: string,
  markdown: string,
  relPath: string,
  corpus: SourceCorpus,
  meta: DocMeta,
): Frontmatter {
  const stem = path.basename(relPath, RECORD_EXT);
  const title = meta.title ?? deriveTitle(markdown, stem);
  const summary = meta.summary ?? deriveSummary(markdown, title);

  const candidate = {
    id,
    title,
    summary,
    kind: meta.kind ?? "synthesis",
    trust: meta.trust ?? "canonical",
    repos: unique(meta.repos ? [...meta.repos] : [corpus.defaultRepo]),
    concepts: unique(meta.concepts ?? []),
    capabilities: unique(meta.capabilities ?? []),
    aliases: unique(meta.aliases ?? []),
    citations: [],
    author: IMPORT_AUTHOR,
    created: IMPORT_DATE,
    last_verified: IMPORT_DATE,
  };

  const parsed = frontmatterSchema.safeParse(candidate);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message))
      .join("; ");
    throw new RecordParseError(`invalid frontmatter for ${corpus.name}/${relPath} — ${details}`);
  }
  return parsed.data;
}

/**
 * Import the given corpora into validated {@link KnowledgeRecord}s (in memory —
 * nothing is written). Records are ordered corpus-by-corpus, files sorted within
 * each, and assigned deterministic ULIDs. Throws {@link RecordParseError} /
 * {@link import("../corpus/Vocabulary.js").VocabularyError} on the first file whose
 * frontmatter or vocabulary tags are invalid.
 */
export function importRecords(opts: ImportOptions = {}): ImportResult {
  const corpora = opts.corpora ?? SOURCE_CORPORA;
  const vocabulary = opts.vocabulary ?? Vocabulary.loadSeed();
  const nextId = monotonicUlidFactory(() => FIXED_ULID_MS, () => 0);

  const imported: ImportedRecord[] = [];
  const warnings: ImportWarning[] = [];
  const stats: Array<{ corpus: string; files: number }> = [];

  for (const corpus of corpora) {
    const files = listMarkdown(corpus.dir);
    stats.push({ corpus: corpus.name, files: files.length });

    // Flag curated entries whose source file is gone (stale curation after a
    // rename/delete) — the inverse of the "no curated metadata" warning below.
    const onDisk = new Set(files);
    for (const curated of Object.keys(corpus.docs)) {
      if (!onDisk.has(curated)) {
        warnings.push({
          source: `${corpus.name}/${curated}`,
          message: "curated metadata for a file that no longer exists on disk",
        });
      }
    }

    for (const relPath of files) {
      const source = `${corpus.name}/${relPath}`;
      const meta = corpus.docs[relPath];
      if (!meta) {
        // Not fatal: the file still imports with defaults (repo + synthesis, no tags)
        // and stays FTS-searchable — but flag it so curation keeps pace with the corpus.
        warnings.push({ source, message: "no curated metadata — imported with defaults" });
      }

      const markdown = fs.readFileSync(path.join(corpus.dir, relPath), "utf8");
      const frontmatter = buildFrontmatter(nextId(), markdown, relPath, corpus, meta ?? {});

      // Validate vocab tags against the glossary (schema only checks shape).
      vocabulary.assertValidConcepts(frontmatter.concepts);
      vocabulary.assertValidCapabilities(frontmatter.capabilities);

      imported.push({ record: { frontmatter, body: markdown }, source });
    }
  }

  return { imported, warnings, stats };
}

/**
 * Write imported records into a corpus directory under `root`: clears any previous
 * `records/` (import is a full re-seed, not an append) and writes one
 * `records/<id>.md` per record, then regenerates the derived artifacts (manifest,
 * reverse indexes, views) and recompiles the structural curator's tiered surface
 * (L1/L2/L3). Returns the generated artifact files (compiled pages excluded — the
 * curator owns those). `asOf` is the reference date TTL staleness is measured against;
 * it defaults to today so a fresh seed reflects the clock.
 */
export function writeCorpus(
  root: string,
  records: readonly KnowledgeRecord[],
  asOf: string = new Date().toISOString().slice(0, 10),
): GeneratedFile[] {
  const recordsDir = path.join(root, CORPUS_LAYOUT.records);
  fs.rmSync(recordsDir, { recursive: true, force: true });
  fs.mkdirSync(recordsDir, { recursive: true });

  for (const record of records) {
    const full = path.join(recordsDir, `${record.frontmatter.id}${RECORD_EXT}`);
    fs.writeFileSync(full, serializeRecord(record), "utf8");
  }

  const files = generateArtifacts(records);
  writeArtifacts(root, files);
  writeCompiled(root, curate(records, { asOf }));
  return files;
}
