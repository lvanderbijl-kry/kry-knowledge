// Evaluate — run each eval question through the search index and score it against
// its expected source docs (see docs/PLAN.md §9 Phase 1).
//
// A question passes when every expected source path resolves within the top-K
// pointers. We match on record→source (not title), so the verdict is stable
// regardless of heading punctuation. The result carries the full top-K so the
// report can show *why* a question passed or failed, not just the boolean.

import { search } from "../search/query.js";
import type { SqliteIndex } from "../search/SqliteIndex.js";
import type { RecordKind } from "../corpus/schema.js";
import { DEFAULT_K, type Question } from "./questions.js";

/** record id → the `<corpus>/<relpath>` it was imported from. */
export type SourceMap = ReadonlyMap<string, string>;

/** One returned pointer, resolved back to its source doc. */
export interface RankedHit {
  readonly rank: number;
  readonly source: string;
  readonly title: string;
  readonly kind: RecordKind;
  readonly trust: string;
  readonly score: number | null;
}

export interface QuestionResult {
  readonly question: Question;
  readonly pass: boolean;
  /** Total records matching query + filters (before the top-K cut). */
  readonly total: number;
  /** Expected sources found, with the rank they appeared at. */
  readonly matched: Array<{ source: string; rank: number }>;
  /** Expected sources absent from the top-K. */
  readonly missing: string[];
  /** Distinct source corpora represented in the top-K (for spanCorpora questions). */
  readonly corporaCovered: string[];
  /** The top-K pointers, resolved to sources — the evidence behind the verdict. */
  readonly topK: RankedHit[];
}

/** Classify a `<corpus>/<relpath>` source to its corpus name (longest matching prefix). */
function corpusOf(source: string, corpusNames: readonly string[]): string | undefined {
  return corpusNames
    .filter((name) => source === name || source.startsWith(`${name}/`))
    .sort((a, b) => b.length - a.length)[0];
}

export interface EvalReport {
  readonly results: QuestionResult[];
  readonly passed: number;
  readonly failed: number;
}

/** Evaluate one question against the index. */
export function evaluateQuestion(
  index: SqliteIndex,
  question: Question,
  sources: SourceMap,
  corpusNames: readonly string[] = [],
): QuestionResult {
  const k = question.k ?? DEFAULT_K;
  const result = search(index, question.query, { ...question.filters, limit: k });

  const topK: RankedHit[] = result.pointers.map((p, i) => ({
    rank: i + 1,
    source: sources.get(p.id) ?? `(unknown id ${p.id})`,
    title: p.title,
    kind: p.kind,
    trust: p.trust,
    score: p.score,
  }));

  const rankBySource = new Map<string, number>();
  for (const hit of topK) {
    if (!rankBySource.has(hit.source)) rankBySource.set(hit.source, hit.rank);
  }

  const matched: Array<{ source: string; rank: number }> = [];
  const missing: string[] = [];
  for (const expected of question.expect) {
    const rank = rankBySource.get(expected);
    if (rank !== undefined) matched.push({ source: expected, rank });
    else missing.push(expected);
  }

  const corporaCovered = [
    ...new Set(topK.map((h) => corpusOf(h.source, corpusNames)).filter((c): c is string => !!c)),
  ].sort();

  const spanOk = !question.spanCorpora || corporaCovered.length >= 2;

  return {
    question,
    pass: missing.length === 0 && spanOk,
    total: result.total,
    matched,
    missing,
    corporaCovered,
    topK,
  };
}

/** Evaluate every question and tally pass/fail. */
export function evaluate(
  index: SqliteIndex,
  questions: readonly Question[],
  sources: SourceMap,
  corpusNames: readonly string[] = [],
): EvalReport {
  const results = questions.map((q) => evaluateQuestion(index, q, sources, corpusNames));
  const passed = results.filter((r) => r.pass).length;
  return { results, passed, failed: results.length - passed };
}
