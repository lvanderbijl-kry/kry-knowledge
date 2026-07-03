// query.ts — the read side of the search index (see docs/PLAN.md §4/§6).
//
// `search()` turns free text + structured filters into the **tier-1 slice**: a
// ranked list of *pointers* (id / path / summary / tags, never the full record
// body) plus the matching index entries as facet counts, so an agent can decide
// what to fetch without reading source. Keyword relevance comes from FTS5 bm25;
// filters (repos / concepts / capabilities / kind / trust) narrow structurally.
//
// This module only reads — it never writes — so it goes through
// `SqliteIndex.connection` rather than owning a database of its own.

import type { RecordKind } from "../corpus/schema.js";
import type { SqliteIndex, TagKind } from "./SqliteIndex.js";
import { BM25_WEIGHTS } from "./SqliteIndex.js";

/** A single search hit: enough to locate and triage a record, never its body. */
export interface Pointer {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly summary: string;
  readonly kind: RecordKind;
  readonly trust: string;
  readonly repos: string[];
  readonly concepts: string[];
  readonly capabilities: string[];
  /** bm25 relevance (lower is more relevant); `null` for a filter-only query. */
  readonly score: number | null;
}

/** Structured filters. Values within a facet are OR-ed; facets are AND-ed together. */
export interface SearchFilters {
  readonly repos?: readonly string[];
  readonly concepts?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly kind?: RecordKind | readonly RecordKind[];
  readonly trust?: string | readonly string[];
}

export interface SearchOptions extends SearchFilters {
  /** Max pointers returned. Defaults to 20. Facets/total still cover the full match set. */
  readonly limit?: number;
}

/** Per-facet value → count of matching records, over the whole (unlimited) match set. */
export interface Facets {
  readonly repos: Record<string, number>;
  readonly concepts: Record<string, number>;
  readonly capabilities: Record<string, number>;
}

export interface SearchResult {
  /** The raw query text as supplied. */
  readonly query: string;
  /** The FTS MATCH expression actually run, or `null` for a filter-only query. */
  readonly match: string | null;
  /** Total records matching query + filters (before `limit`). */
  readonly total: number;
  /** The tier-1 slice: ranked pointers, capped at `limit`. */
  readonly pointers: Pointer[];
  /** Matching index entries: facet value → count across the full match set. */
  readonly facets: Facets;
}

const DEFAULT_LIMIT = 20;

/**
 * Compile free-text into an FTS5 MATCH expression, or `null` if it holds no
 * searchable token. Each token is quoted (so an FTS keyword like `and`/`or`/`not`
 * is matched literally rather than parsed as an operator) and given a `*` prefix
 * (so `book` matches `booking`). Multiple tokens are implicitly AND-ed.
 */
export function toMatchExpression(text: string): string | null {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu);
  if (!tokens || tokens.length === 0) return null;
  return tokens.map((token) => `"${token}"*`).join(" ");
}

/** `?, ?, …` for an n-length IN (...) list. */
function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(", ");
}

/** Coerce a scalar-or-array filter value into a plain array (dropping undefined). */
function asArray<T>(value: T | readonly T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? [...value] : [value as T];
}

interface Predicate {
  readonly from: string;
  readonly where: string;
  readonly params: (string | number)[];
}

/** Build the shared FROM + WHERE (and its params) for both the row and facet queries. */
function buildPredicate(matchExpr: string | null, filters: SearchFilters): Predicate {
  const useFts = matchExpr !== null;
  const from = useFts
    ? "FROM records_fts JOIN records r ON r.rowid = records_fts.rowid"
    : "FROM records r";

  const clauses: string[] = [];
  const params: (string | number)[] = [];

  if (useFts) {
    clauses.push("records_fts MATCH ?");
    params.push(matchExpr);
  }

  const tagFacets: Array<[TagKind, string[]]> = [
    ["repo", asArray(filters.repos)],
    ["concept", asArray(filters.concepts)],
    ["capability", asArray(filters.capabilities)],
  ];
  for (const [kind, values] of tagFacets) {
    if (values.length === 0) continue;
    clauses.push(
      `r.rowid IN (SELECT record_rowid FROM record_tags WHERE kind = ? AND value IN (${placeholders(
        values.length,
      )}))`,
    );
    params.push(kind, ...values);
  }

  const kinds = asArray(filters.kind);
  if (kinds.length > 0) {
    clauses.push(`r.kind IN (${placeholders(kinds.length)})`);
    params.push(...kinds);
  }
  const trusts = asArray(filters.trust);
  if (trusts.length > 0) {
    clauses.push(`r.trust IN (${placeholders(trusts.length)})`);
    params.push(...trusts);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  return { from, where, params };
}

interface CoreRow {
  rowid: number;
  id: string;
  path: string;
  title: string;
  summary: string;
  kind: RecordKind;
  trust: string;
  score: number | null;
}

/**
 * Search the index for the tier-1 slice matching `query` and the given filters.
 * Returns ranked pointers (id/path/summary/tags — **never** the record body) plus
 * facet counts over the full match set. An empty query with no filters lists the
 * whole corpus (ordered by id); an empty query *with* filters is a pure filter.
 */
export function search(
  index: SqliteIndex,
  query: string,
  options: SearchOptions = {},
): SearchResult {
  const db = index.connection;
  const matchExpr = toMatchExpression(query);
  const useFts = matchExpr !== null;
  const limit = Math.max(1, Math.trunc(options.limit ?? DEFAULT_LIMIT));

  const { from, where, params } = buildPredicate(matchExpr, options);

  // Ranked rows (bm25 ascending = most relevant first; id breaks ties for
  // determinism). For a filter-only query there is no relevance, so order by id.
  const w = BM25_WEIGHTS;
  const scoreExpr = useFts
    ? `bm25(records_fts, ${w.title}, ${w.summary}, ${w.body}, ${w.aliases})`
    : "NULL";
  const order = useFts ? "ORDER BY score ASC, r.id ASC" : "ORDER BY r.id ASC";
  const rowSql =
    `SELECT r.rowid AS rowid, r.id AS id, r.path AS path, r.title AS title, ` +
    `r.summary AS summary, r.kind AS kind, r.trust AS trust, ${scoreExpr} AS score ` +
    `${from} ${where} ${order} LIMIT ?`;
  const rows = db.prepare(rowSql).all(...params, limit) as unknown as CoreRow[];

  // Total across the full (unlimited) match set.
  const totalRow = db.prepare(`SELECT COUNT(*) AS n ${from} ${where}`).get(...params) as {
    n: number;
  };

  // Tags for the returned pointers, grouped by rowid.
  const tagsByRow = new Map<number, { repos: string[]; concepts: string[]; capabilities: string[] }>();
  for (const row of rows) {
    tagsByRow.set(row.rowid, { repos: [], concepts: [], capabilities: [] });
  }
  if (rows.length > 0) {
    const rowids = rows.map((r) => r.rowid);
    const tagRows = db
      .prepare(
        `SELECT record_rowid AS rowid, kind, value FROM record_tags ` +
          `WHERE record_rowid IN (${placeholders(rowids.length)})`,
      )
      .all(...rowids) as unknown as Array<{ rowid: number; kind: TagKind; value: string }>;
    for (const tag of tagRows) {
      const bucket = tagsByRow.get(tag.rowid);
      if (!bucket) continue;
      if (tag.kind === "repo") bucket.repos.push(tag.value);
      else if (tag.kind === "concept") bucket.concepts.push(tag.value);
      else bucket.capabilities.push(tag.value);
    }
  }

  const pointers: Pointer[] = rows.map((row) => {
    const tags = tagsByRow.get(row.rowid)!;
    return {
      id: row.id,
      path: row.path,
      title: row.title,
      summary: row.summary,
      kind: row.kind,
      trust: row.trust,
      repos: tags.repos.sort((a, b) => a.localeCompare(b)),
      concepts: tags.concepts.sort((a, b) => a.localeCompare(b)),
      capabilities: tags.capabilities.sort((a, b) => a.localeCompare(b)),
      score: row.score,
    };
  });

  // Facets: tag counts across the full match set (the "matching index entries").
  const facetRows = db
    .prepare(
      `SELECT kind, value, COUNT(*) AS n FROM record_tags ` +
        `WHERE record_rowid IN (SELECT r.rowid ${from} ${where}) ` +
        `GROUP BY kind, value ORDER BY kind, value`,
    )
    .all(...params) as unknown as Array<{ kind: TagKind; value: string; n: number }>;
  const facets: Facets = { repos: {}, concepts: {}, capabilities: {} };
  for (const { kind, value, n } of facetRows) {
    const target =
      kind === "repo" ? facets.repos : kind === "concept" ? facets.concepts : facets.capabilities;
    target[value] = n;
  }

  return { query, match: matchExpr, total: totalRow.n, pointers, facets };
}
