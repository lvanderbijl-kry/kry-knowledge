// Dedup → supersede/merge candidates at write time (docs/PLAN.md §5 Phase 3; work
// issue #11 wired the write path, #12 strengthened the dedup).
//
// Before a write appends a new record, we surface the live records that already
// look like it, so the caller can choose to `supersedes` an existing claim (or
// merge into it) rather than silently fork a near-duplicate. We do **not** block
// or auto-supersede — the corpus keeps `supersedes` author-driven — we only
// *inform*.
//
// Two deterministic passes, both pure and non-blocking:
//   1. Retrieve — run the draft's title + summary through the resident search
//      index (FTS bm25) and keep the ranked live hits that also share a tag
//      (repo / concept / capability) with the draft. Text relevance catches
//      "same words, different phrasing"; the tag-overlap gate keeps an incidental
//      keyword collision in an unrelated area from reading as a duplicate.
//   2. Re-rank — for each surviving hit, compute a Jaccard token-overlap
//      similarity over the full `title + summary + body` of the draft vs. the
//      candidate, and order by that (bm25 score breaks ties). The retrieval step
//      only sees the draft's title + summary, so a near-duplicate whose overlap
//      lives in the *body* is retrieved on a shared tag/keyword but only ranked
//      correctly once the body is weighed here.
//
// Pure string ops throughout: no stemming, no embeddings, no new dependencies.
// The write path depends only on the {@link DedupCandidate} shape.

import type { ReadModel } from "../read/ReadModel.js";

/** The draft fields a candidate search is computed from. */
export interface CandidateQuery {
  readonly title: string;
  readonly summary: string;
  /**
   * The draft's body. Optional so callers that only have the summary (e.g. the
   * pre-persist {@link WriteService} hook) need no change; when present it feeds
   * the body-level similarity re-rank alongside the candidate bodies.
   */
  readonly body?: string;
  readonly repos: readonly string[];
  readonly concepts: readonly string[];
  readonly capabilities: readonly string[];
}

/** An existing live record that resembles the draft — a supersede/merge candidate. */
export interface DedupCandidate {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly summary: string;
  readonly kind: string;
  readonly trust: string;
  readonly repos: string[];
  readonly concepts: string[];
  readonly capabilities: string[];
  /** bm25 relevance of the draft text against this record (lower = closer); `null` if unscored. */
  readonly score: number | null;
  /**
   * Jaccard token overlap of the draft against this candidate, in `[0, 1]`:
   * `title + summary + body` on both sides when the draft supplies a body, else
   * `title + summary` on both. The primary sort key; `score` breaks ties.
   */
  readonly similarity: number;
  /** Human-readable why-surfaced note: the overlapping tags and the similarity. */
  readonly reason: string;
}

/** Default number of candidates returned. */
export const DEFAULT_CANDIDATE_LIMIT = 5;

/** Values in `a` that also appear in `b`, order-preserving over `a`. */
function shared(a: readonly string[], b: readonly string[]): string[] {
  const set = new Set(b);
  return a.filter((value) => set.has(value));
}

/**
 * Lowercased word-token set of `text`. Matches the search index's tokenization
 * (`toMatchExpression` in `../search/query.ts`) exactly — letters/digits **and
 * underscore** form a token — so the re-rank splits snake_case identifiers (e.g.
 * `token_bucket`) the same way retrieval did; other punctuation is dropped.
 */
function tokenize(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
}

/** Jaccard similarity of two token sets: |A ∩ B| / |A ∪ B|, `0` when both empty. */
function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  const aIsSmaller = a.size <= b.size;
  const smaller = aIsSmaller ? a : b;
  const larger = aIsSmaller ? b : a;
  let intersection = 0;
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** The candidate record's body, or `""` if it can't be resolved (never throws). */
function bodyOf(model: ReadModel, id: string): string {
  const got = model.get(id);
  return got?.type === "record" ? got.body : "";
}

/** Compose the why-surfaced note from the tag overlaps and the similarity. */
function reasonFor(
  sharedRepos: string[],
  sharedConcepts: string[],
  sharedCaps: string[],
  similarity: number,
): string {
  const parts: string[] = [];
  if (sharedRepos.length) parts.push(`repos: ${sharedRepos.join(", ")}`);
  if (sharedConcepts.length) parts.push(`concepts: ${sharedConcepts.join(", ")}`);
  if (sharedCaps.length) parts.push(`capabilities: ${sharedCaps.join(", ")}`);
  return `similar text; shares ${parts.join("; ")}; similarity ${similarity.toFixed(2)}`;
}

/**
 * Find supersede/merge candidates for a draft against the current corpus. Retrieves
 * live records for the draft's title + summary text, gates them on shared tags,
 * then re-ranks the survivors by body-aware Jaccard similarity (bm25 `score` breaks
 * ties). Returns the top `limit`, most-similar first.
 *
 * `model` is the *pre-write* read model, so a draft never matches itself. Returns
 * an empty array when nothing resembles the draft (a genuinely new record) or when
 * the corpus is empty.
 */
export function findCandidates(
  model: ReadModel,
  query: CandidateQuery,
  limit: number = DEFAULT_CANDIDATE_LIMIT,
): DedupCandidate[] {
  const text = `${query.title} ${query.summary}`.trim();
  // Over-fetch so the tag-overlap gate + re-rank below still yield up to `limit`.
  const result = model.search(text, { limit: Math.max(limit * 4, limit) });

  // Weigh bodies only when the draft supplies one, and then on both sides — else
  // the draft (title+summary only) and a body-bearing candidate are compared over
  // asymmetric token sets, which systematically shrinks Jaccard for candidates
  // with longer bodies and can reorder the results.
  const includeBody = Boolean(query.body);
  const draftTokens = tokenize(
    includeBody ? `${query.title} ${query.summary} ${query.body}` : `${query.title} ${query.summary}`,
  );

  const candidates: DedupCandidate[] = [];
  for (const p of result.pointers) {
    const sharedRepos = shared(p.repos, query.repos);
    const sharedConcepts = shared(p.concepts, query.concepts);
    const sharedCaps = shared(p.capabilities, query.capabilities);
    if (sharedRepos.length + sharedConcepts.length + sharedCaps.length === 0) continue;

    const candidateTokens = tokenize(
      includeBody ? `${p.title} ${p.summary} ${bodyOf(model, p.id)}` : `${p.title} ${p.summary}`,
    );
    const similarity = jaccard(draftTokens, candidateTokens);

    candidates.push({
      id: p.id,
      path: p.path,
      title: p.title,
      summary: p.summary,
      kind: p.kind,
      trust: p.trust,
      repos: p.repos,
      concepts: p.concepts,
      capabilities: p.capabilities,
      score: p.score,
      similarity,
      reason: reasonFor(sharedRepos, sharedConcepts, sharedCaps, similarity),
    });
  }

  // Re-rank: similarity desc, then bm25 score asc (lower = closer; unscored last).
  candidates.sort((a, b) => {
    if (b.similarity !== a.similarity) return b.similarity - a.similarity;
    const scoreA = a.score ?? Number.POSITIVE_INFINITY;
    const scoreB = b.score ?? Number.POSITIVE_INFINITY;
    return scoreA - scoreB;
  });

  return candidates.slice(0, limit);
}
