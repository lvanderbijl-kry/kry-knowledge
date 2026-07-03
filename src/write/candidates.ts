// Dedup → supersede/merge candidates at write time (docs/PLAN.md §5 Phase 3; work
// issue #11, feeding the richer dedup of #12).
//
// Before a write appends a new record, we surface the live records that already
// look like it, so the caller can choose to `supersedes` an existing claim (or
// merge into it) rather than silently fork a near-duplicate. We do **not** block
// or auto-supersede — the corpus keeps `supersedes` author-driven — we only
// *inform*.
//
// The signal is intentionally simple and deterministic: run the draft's own
// title + summary text through the resident search index and keep the ranked live
// hits that also share a tag (repo / concept / capability) with the draft. Text
// relevance catches "same words, different phrasing"; the tag-overlap gate keeps
// an incidental keyword collision in an unrelated area from reading as a
// duplicate. #12 will replace this heuristic with a stronger dedup; the write
// path only depends on the {@link DedupCandidate} shape.

import type { ReadModel } from "../read/ReadModel.js";

/** The draft fields a candidate search is computed from. */
export interface CandidateQuery {
  readonly title: string;
  readonly summary: string;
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
  /** Human-readable why-surfaced note: the overlapping tags that qualified it. */
  readonly reason: string;
}

/** Default number of candidates returned. */
export const DEFAULT_CANDIDATE_LIMIT = 5;

/** Values in `a` that also appear in `b`, order-preserving over `a`. */
function shared(a: readonly string[], b: readonly string[]): string[] {
  const set = new Set(b);
  return a.filter((value) => set.has(value));
}

/** Compose the why-surfaced note from the tag overlaps between draft and candidate. */
function reasonFor(sharedRepos: string[], sharedConcepts: string[], sharedCaps: string[]): string {
  const parts: string[] = [];
  if (sharedRepos.length) parts.push(`repos: ${sharedRepos.join(", ")}`);
  if (sharedConcepts.length) parts.push(`concepts: ${sharedConcepts.join(", ")}`);
  if (sharedCaps.length) parts.push(`capabilities: ${sharedCaps.join(", ")}`);
  return `similar text; shares ${parts.join("; ")}`;
}

/**
 * Find supersede/merge candidates for a draft against the current corpus. Searches
 * the live records for the draft's title + summary text and returns those that also
 * share at least one tag with the draft, most-relevant first, capped at `limit`.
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
  // Over-fetch a little so the tag-overlap gate below still yields up to `limit`.
  const result = model.search(text, { limit: Math.max(limit * 4, limit) });

  const candidates: DedupCandidate[] = [];
  for (const p of result.pointers) {
    const sharedRepos = shared(p.repos, query.repos);
    const sharedConcepts = shared(p.concepts, query.concepts);
    const sharedCaps = shared(p.capabilities, query.capabilities);
    if (sharedRepos.length + sharedConcepts.length + sharedCaps.length === 0) continue;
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
      reason: reasonFor(sharedRepos, sharedConcepts, sharedCaps),
    });
    if (candidates.length >= limit) break;
  }
  return candidates;
}
