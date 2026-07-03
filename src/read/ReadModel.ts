// ReadModel — the resident, read-only view the service serves over MCP and REST
// (docs/PLAN.md §5, Phase 2). Built once at boot from the cloned corpus's records,
// it is the single place the two transports share so `knowledge_search` /
// `knowledge_get` / the reverse lookups behave identically however they're called.
//
// It holds, all derived purely from the record set (no LLM, deterministic):
//   • an FTS5 + metadata SqliteIndex for `search()` (supersede-aware, trust-ranked);
//   • the structural curator's compiled tier (L1 index + per-service L2 cards +
//     per-capability L3 traces) held in memory, so `knowledge_by_repo` returns the
//     L2 card and `knowledge_by_capability` the L3 trace without the corpus having
//     to commit the compiled files; and
//   • a path→content map of every servable artifact (records, compiled pages,
//     manifest/indexes/views) so `knowledge_get(path)` serves only known paths —
//     there is no filesystem lookup, so no path-traversal surface.
//
// Staleness. Search pointers don't otherwise carry a freshness signal, so every
// pointer (and every `knowledge_get` on a record) is augmented with its
// curator-assigned altitude (L2 single-repo / L3 multi-repo) and a `stale_after`
// derived from the record's own `last_verified` + that altitude's TTL, plus a
// `stale` flag against the boot-time `asOf`. This mirrors the curator's page TTLs so
// a record and the page it compiles into agree on when they go stale.

import {
  addMonths,
  compilePages,
  renderCompiledIndex,
  DEFAULT_TTL_MONTHS,
  type Altitude,
  type CompiledPage,
} from "../corpus/curator.js";
import { CORPUS_LAYOUT } from "../corpus/layout.js";
import { generateArtifacts } from "../corpus/generators.js";
import { serializeRecord, type KnowledgeRecord, type RecordKind } from "../corpus/schema.js";
import { SqliteIndex, recordPath } from "../search/SqliteIndex.js";
import { search, type Pointer, type SearchOptions, type SearchResult } from "../search/query.js";

/** Crockford base32 ULID — used to tell a `knowledge_get` id from a path. */
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * A record's freshness signal, surfaced on every pointer and record so a consumer
 * can judge how far to trust it. Altitude is curator-assigned from the record's
 * `repos` scope; `stale_after` is `last_verified` + the altitude's TTL.
 */
export interface Freshness {
  /** L2 (single-repo) or L3 (multi-repo); `null` when the record names no repo. */
  readonly altitude: Altitude | null;
  /** `last_verified` + the altitude TTL, or `null` when there is no altitude. */
  readonly staleAfter: string | null;
  /** Whether `asOf` is past `staleAfter`. `false` when there is no `staleAfter`. */
  readonly stale: boolean;
}

/** A search pointer augmented with its freshness signal. */
export interface ApiPointer extends Pointer {
  readonly altitude: Altitude | null;
  readonly staleAfter: string | null;
  readonly stale: boolean;
}

/** {@link SearchResult} with freshness-augmented pointers. */
export interface ApiSearchResult extends Omit<SearchResult, "pointers"> {
  readonly pointers: ApiPointer[];
}

/** A compiled L2/L3 page as returned by a reverse lookup or `knowledge_get(path)`. */
export interface PageView {
  readonly altitude: Altitude;
  readonly path: string;
  readonly staleAfter: string;
  readonly stale: boolean;
  readonly lineCount: number;
  readonly overThreshold: boolean;
  readonly seams: string[];
  /** Ids of the records compiled into this page, sorted. */
  readonly records: string[];
  readonly content: string;
}

/** The three cross-cutting reverse lookups share one envelope shape. */
export interface ReverseLookupResult {
  readonly kind: "repo" | "concept" | "capability";
  readonly key: string;
  /** Live records tagged with `key` — the tier-1 slice (supersede-aware, trust-ranked). */
  readonly pointers: ApiPointer[];
  /**
   * The compiled card for this key: the L2 card for a repo, the L3 trace for a
   * capability, `null` for a concept (concepts have no compiled page — only the
   * pointer slice). Also `null` when no live single-scope record compiles for the key.
   */
  readonly page: PageView | null;
}

/** What `knowledge_get` resolved to. `content` is always the full rendered text. */
export type GetResult =
  | {
      readonly type: "record";
      readonly id: string;
      readonly path: string;
      readonly frontmatter: KnowledgeRecord["frontmatter"];
      readonly body: string;
      readonly freshness: Freshness;
      readonly content: string;
    }
  | { readonly type: "page"; readonly path: string; readonly page: PageView }
  | { readonly type: "artifact"; readonly path: string; readonly content: string };

export interface ReadModelOptions {
  /**
   * Reference "today" (ISO `YYYY-MM-DD`) staleness is measured against. Fixed at
   * boot so the resident model's staleness is stable between rebuilds; injected in
   * tests for determinism.
   */
  readonly asOf: string;
  /** Override per-altitude TTL months; defaults to the curator's {@link DEFAULT_TTL_MONTHS}. */
  readonly ttlMonths?: Partial<Record<Altitude, number>>;
}

/** A servable artifact behind `knowledge_get(path)`, tagged by what it is. */
type Servable =
  | { readonly type: "record"; readonly record: KnowledgeRecord }
  | { readonly type: "page"; readonly page: PageView }
  | { readonly type: "artifact"; readonly content: string };

/**
 * Altitude a record compiles into, from its `repos` scope — mirrors the curator's
 * bucketing: one repo → L2, many → L3, none → no page.
 */
function altitudeOf(record: KnowledgeRecord): Altitude | null {
  const repos = new Set(record.frontmatter.repos);
  if (repos.size === 1) return "L2";
  if (repos.size > 1) return "L3";
  return null;
}

export class ReadModel {
  private readonly index: SqliteIndex;
  private readonly asOf: string;
  private readonly ttlMonths: Readonly<Record<Altitude, number>>;
  /** id → record, for freshness lookups and `knowledge_get(id)`. */
  private readonly byId: Map<string, KnowledgeRecord>;
  /** repo → its compiled L2 card. */
  private readonly l2: Map<string, PageView>;
  /** capability → its compiled L3 trace. */
  private readonly l3: Map<string, PageView>;
  /** Corpus-relative path → servable artifact (the only paths `get` will serve). */
  private readonly servables: Map<string, Servable>;

  private constructor(
    records: readonly KnowledgeRecord[],
    index: SqliteIndex,
    options: ReadModelOptions,
  ) {
    this.index = index;
    this.asOf = options.asOf;
    this.ttlMonths = { ...DEFAULT_TTL_MONTHS, ...options.ttlMonths };
    this.byId = new Map(records.map((r) => [r.frontmatter.id, r]));
    this.l2 = new Map();
    this.l3 = new Map();
    this.servables = new Map();

    // Records: full body servable by `records/<id>.md`.
    for (const record of records) {
      this.servables.set(recordPath(record.frontmatter.id), { type: "record", record });
    }

    // Compiled tier (curator): L2 cards, L3 traces, and the L1 index.
    const pages = compilePages(records, { asOf: this.asOf, ttlMonths: options.ttlMonths });
    for (const page of pages) {
      const view = toPageView(page);
      this.servables.set(page.path, { type: "page", page: view });
      (page.altitude === "L2" ? this.l2 : this.l3).set(page.key, view);
    }
    this.servables.set(CORPUS_LAYOUT.compiledIndex, {
      type: "artifact",
      content: renderCompiledIndex(pages, { asOf: this.asOf }),
    });

    // Derived artifacts (manifest, reverse indexes, aggregate views).
    for (const file of generateArtifacts(records)) {
      this.servables.set(file.path, { type: "artifact", content: file.content });
    }
  }

  /** Build the resident model over a record set, constructing its own SqliteIndex. */
  static build(records: readonly KnowledgeRecord[], options: ReadModelOptions): ReadModel {
    return new ReadModel(records, SqliteIndex.build(records), options);
  }

  /** Number of records backing the model (all records, superseded included). */
  get recordCount(): number {
    return this.byId.size;
  }

  /** Freshness for a record already in hand (avoids a map lookup). */
  private freshnessOf(record: KnowledgeRecord): Freshness {
    const altitude = altitudeOf(record);
    if (altitude === null) return { altitude: null, staleAfter: null, stale: false };
    const staleAfter = addMonths(record.frontmatter.last_verified, this.ttlMonths[altitude]);
    return { altitude, staleAfter, stale: this.asOf > staleAfter };
  }

  /** Attach freshness to a search pointer via its record id. */
  private augment(pointer: Pointer): ApiPointer {
    const record = this.byId.get(pointer.id);
    const freshness: Freshness = record
      ? this.freshnessOf(record)
      : { altitude: null, staleAfter: null, stale: false };
    return { ...pointer, ...freshness };
  }

  /**
   * `knowledge_search`: the tier-1 slice for `query` + filters — pointers (never
   * bodies) plus facet counts — each pointer carrying trust, altitude and staleness.
   * Supersede-exclusion and trust ranking come from the underlying `search()`.
   */
  search(query: string, options: SearchOptions = {}): ApiSearchResult {
    const result = search(this.index, query, options);
    return { ...result, pointers: result.pointers.map((p) => this.augment(p)) };
  }

  /**
   * `knowledge_get`: resolve a ULID id or a corpus-relative path to its full content
   * — a record (frontmatter + body + freshness), a compiled L2/L3 page, or a derived
   * artifact. Returns `undefined` for an unknown id/path. Only paths the model knows
   * about are servable, so a caller cannot read outside the corpus.
   */
  get(ref: string): GetResult | undefined {
    const path = ULID_RE.test(ref) ? recordPath(ref) : ref;
    const servable = this.servables.get(path);
    if (!servable) return undefined;
    if (servable.type === "record") return this.recordResult(servable.record);
    if (servable.type === "page") return { type: "page", path, page: servable.page };
    return { type: "artifact", path, content: servable.content };
  }

  private recordResult(record: KnowledgeRecord): GetResult {
    return {
      type: "record",
      id: record.frontmatter.id,
      path: recordPath(record.frontmatter.id),
      frontmatter: record.frontmatter,
      body: record.body,
      freshness: this.freshnessOf(record),
      content: serializeRecord(record),
    };
  }

  /** `knowledge_by_repo`: records tagged with `repo`, plus its compiled L2 card. */
  byRepo(repo: string): ReverseLookupResult {
    return {
      kind: "repo",
      key: repo,
      pointers: this.search("", { repos: [repo] }).pointers,
      page: this.l2.get(repo) ?? null,
    };
  }

  /** `knowledge_by_concept`: records tagged with `slug`. Concepts have no compiled page. */
  byConcept(slug: string): ReverseLookupResult {
    return {
      kind: "concept",
      key: slug,
      pointers: this.search("", { concepts: [slug] }).pointers,
      page: null,
    };
  }

  /** `knowledge_by_capability`: records tagged with `slug`, plus its compiled L3 trace. */
  byCapability(slug: string): ReverseLookupResult {
    return {
      kind: "capability",
      key: slug,
      pointers: this.search("", { capabilities: [slug] }).pointers,
      page: this.l3.get(slug) ?? null,
    };
  }

  /** Release the underlying index connection. */
  close(): void {
    this.index.close();
  }
}

/** Project a curator {@link CompiledPage} onto the wire {@link PageView}. */
function toPageView(page: CompiledPage): PageView {
  return {
    altitude: page.altitude,
    path: page.path,
    staleAfter: page.staleAfter,
    stale: page.stale,
    lineCount: page.lineCount,
    overThreshold: page.overThreshold,
    seams: [...page.seams],
    records: page.records.map((r) => r.frontmatter.id),
    content: page.content,
  };
}

/** Re-exported for transports that build {@link SearchOptions} from request params. */
export type { RecordKind };
