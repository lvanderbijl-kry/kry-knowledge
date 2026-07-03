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
  /** The id this record supersedes, or `null`. Only non-null on a record that
   *  replaced an earlier one; surfaced so history mode can show the lineage. */
  readonly supersedes: string | null;
  /** ids of the other returned live pointers that share ≥1 repo AND ≥1 concept
   *  with this one — co-located claims the reader should weigh together. Sorted,
   *  and computed only over live (non-superseded) pointers in this result. */
  readonly coLocated: string[];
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
  /** Surface superseded records too (history mode). Off by default: `supersedes`
   *  is authoritative, so a record another record supersedes is hidden and the
   *  newest in the chain stands in for it. */
  readonly includeSuperseded?: boolean;
}

/**
 * Ranking boost for `canonical` trust. bm25 scores are ≤ 0 (more negative = more
 * relevant), so scaling a canonical record's score by this factor pushes it a
 * little further "up" the ranking. It is a *proportional* nudge, not a sort key:
 * at comparable relevance a canonical record sorts ahead of a proposed one, but a
 * much-more-relevant proposed record keeps its lead because a small proportion of
 * a small (near-zero) score stays small. Trust weights ranking; it never overrides it.
 */
export const CANONICAL_RANK_BOOST = 1.15;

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

/** Do two tag lists share at least one value? */
function overlaps(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(a);
  return b.some((value) => set.has(value));
}

/**
 * Compute, for each live pointer, the ids of the other live pointers it is
 * *co-located* with — sharing ≥1 repo AND ≥1 concept. Two live records that touch
 * the same repo and the same concept are competing claims about the same thing, so
 * we surface them together (the reader decides; we do no contradiction detection).
 *
 * Pairwise and symmetric, over the returned pointer slice only (what the reader
 * sees). Superseded pointers (history mode) never participate.
 */
function coLocations(
  pointers: readonly {
    id: string;
    repos: readonly string[];
    concepts: readonly string[];
    live: boolean;
  }[],
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const live = pointers.filter((p) => p.live);
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i];
      const b = live[j];
      if (overlaps(a.repos, b.repos) && overlaps(a.concepts, b.concepts)) {
        (result.get(a.id) ?? result.set(a.id, []).get(a.id)!).push(b.id);
        (result.get(b.id) ?? result.set(b.id, []).get(b.id)!).push(a.id);
      }
    }
  }
  for (const ids of result.values()) ids.sort((x, y) => x.localeCompare(y));
  return result;
}

interface Predicate {
  readonly from: string;
  readonly where: string;
  readonly params: (string | number)[];
}

/** Build the shared FROM + WHERE (and its params) for both the row and facet queries. */
function buildPredicate(
  matchExpr: string | null,
  filters: SearchFilters,
  includeSuperseded: boolean,
): Predicate {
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

  // Supersede is authoritative: by default drop any record that some *other*
  // record supersedes, so only the newest in each chain survives. A correlated
  // NOT EXISTS — no recursion — so a supersede cycle can't hang the query.
  if (!includeSuperseded) {
    clauses.push("NOT EXISTS (SELECT 1 FROM records sup WHERE sup.supersedes = r.id)");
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
  supersedes: string | null;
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
  const includeSuperseded = options.includeSuperseded ?? false;

  const { from, where, params } = buildPredicate(matchExpr, options, includeSuperseded);

  // Ranked rows (bm25 ascending = most relevant first; id breaks ties for
  // determinism). For a filter-only query there is no relevance, so order by id.
  // `score` is the raw bm25 relevance we report; ordering uses a trust-boosted
  // score so `canonical` outranks `proposed` at comparable relevance (see
  // CANONICAL_RANK_BOOST). No boost applies to a filter-only query — there is no
  // relevance to weight — so those still order by id.
  const w = BM25_WEIGHTS;
  const scoreExpr = useFts
    ? `bm25(records_fts, ${w.title}, ${w.summary}, ${w.body}, ${w.aliases})`
    : "NULL";
  // Order by the trust-boosted score. The `score` alias is computed once and
  // reused here (SQLite resolves the alias in ORDER BY), so bm25 is not
  // evaluated a second time per row just to rank.
  const order = useFts
    ? `ORDER BY score * (CASE WHEN r.trust = 'canonical' THEN ${CANONICAL_RANK_BOOST} ELSE 1 END) ASC, r.id ASC`
    : "ORDER BY r.id ASC";
  const rowSql =
    `SELECT r.rowid AS rowid, r.id AS id, r.path AS path, r.title AS title, ` +
    `r.summary AS summary, r.kind AS kind, r.trust AS trust, r.supersedes AS supersedes, ` +
    `${scoreExpr} AS score ` +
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

  // Which of the returned rows are live (non-superseded)? In default mode every
  // returned row is live by construction; in history mode some are superseded and
  // must be excluded from co-location, which is a relationship between *live* claims.
  const supersededReturned =
    includeSuperseded && rows.length > 0
      ? new Set(
          (
            db
              .prepare(
                `SELECT DISTINCT supersedes AS s FROM records ` +
                  `WHERE supersedes IN (${placeholders(rows.length)})`,
              )
              .all(...rows.map((r) => r.id)) as unknown as Array<{ s: string }>
          ).map((r) => r.s),
        )
      : new Set<string>();

  const partial = rows.map((row) => {
    const tags = tagsByRow.get(row.rowid)!;
    return {
      id: row.id,
      path: row.path,
      title: row.title,
      summary: row.summary,
      kind: row.kind,
      trust: row.trust,
      supersedes: row.supersedes ?? null,
      repos: tags.repos.sort((a, b) => a.localeCompare(b)),
      concepts: tags.concepts.sort((a, b) => a.localeCompare(b)),
      capabilities: tags.capabilities.sort((a, b) => a.localeCompare(b)),
      score: row.score,
      live: !supersededReturned.has(row.id),
    };
  });

  const coLocated = coLocations(partial);

  const pointers: Pointer[] = partial.map((p) => ({
    id: p.id,
    path: p.path,
    title: p.title,
    summary: p.summary,
    kind: p.kind,
    trust: p.trust,
    repos: p.repos,
    concepts: p.concepts,
    capabilities: p.capabilities,
    supersedes: p.supersedes,
    coLocated: coLocated.get(p.id) ?? [],
    score: p.score,
  }));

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
