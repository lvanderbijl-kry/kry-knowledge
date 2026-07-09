// Write-time dedup unit tests (work issue #12): the body-aware supersede/merge
// candidate finder. Built off a small in-memory corpus (no git, no disk) so the
// re-rank is exercised deterministically:
//   • a near-duplicate whose overlap lives in the *body* is retrieved on a shared
//     tag/keyword and — once the body is weighed — ranked above a record that is a
//     closer match on title+summary alone (a naive title+summary-only signal would
//     have missed it);
//   • a genuinely distinct draft surfaces nothing;
//   • the tag-overlap gate still excludes a text-only hit that shares no tag;
//   • every candidate carries a `similarity` in [0,1] and reports it in `reason`.

import { describe, it, expect } from "vitest";
import { ReadModel } from "../read/ReadModel.js";
import type { KnowledgeRecord } from "../corpus/schema.js";
import { findCandidates, type CandidateQuery } from "../write/candidates.js";
import { AS_OF, rec } from "./fixtures.js";

// ── ids (Crockford base32 ULIDs, 26 chars) ──────────────────────────────────────
const ID_BODY_MATCH = "01J9Z6H8Q0X4K3M2N1P5R7T9A0";
const ID_WEAK = "01J9Z6H8Q0X4K3M2N1P5R7T9A1";
const ID_TEXT_ONLY = "01J9Z6H8Q0X4K3M2N1P5R7T9A2";
const ID_IDENTICAL = "01J9Z6H8Q0X4K3M2N1P5R7T9A3";

const GATEWAY_TAGS = {
  repos: ["kry-gateway"],
  concepts: ["rate-limiting"],
  capabilities: ["throttling"],
};

/** Build a record off the fixture defaults with a custom body. */
function record(
  id: string,
  over: Partial<KnowledgeRecord["frontmatter"]>,
  body: string,
): KnowledgeRecord {
  return { ...rec(id, over), body };
}

/** The distinctive body shared verbatim by the draft and its true duplicate. */
const SHARED_BODY = "token bucket refill ceiling reject burst";

/**
 * Draft the finder runs against. Short title+summary so FTS retrieval (which ANDs
 * every token) stays predictable; the discriminating signal lives in the body.
 */
const DRAFT: CandidateQuery = {
  title: "rate limiting",
  summary: "gateway throttling",
  body: SHARED_BODY,
  ...GATEWAY_TAGS,
};

// The true duplicate: title+summary padded with extra words (so it is a *weaker*
// title+summary match than `WEAK`), but its body is identical to the draft's.
const BODY_MATCH = record(
  ID_BODY_MATCH,
  { title: "rate limiting throttling gateway extra words here", summary: "gateway throttling misc", ...GATEWAY_TAGS },
  SHARED_BODY,
);

// A weaker match whose title+summary are identical to the draft's, but whose body
// is unrelated — the closer title+summary match, the more distant real neighbour.
const WEAK = record(
  ID_WEAK,
  { title: "rate limiting", summary: "gateway throttling", ...GATEWAY_TAGS },
  "logging and metrics dashboards",
);

// Matches the draft text but shares no tag — must be gated out.
const TEXT_ONLY = record(
  ID_TEXT_ONLY,
  {
    title: "rate limiting gateway throttling",
    summary: "unrelated area",
    repos: ["kry-billing"],
    concepts: ["invoicing"],
    capabilities: ["payments"],
  },
  "nothing in common here",
);

function buildModel(records: readonly KnowledgeRecord[]): ReadModel {
  return ReadModel.build(records, { asOf: AS_OF });
}

// A naive title+summary-only signal (no body, no bm25 retrieval) — used below to
// show it would have ranked the wrong record first, unlike the actual body-aware
// re-rank in `findCandidates`.
function titleSummaryJaccard(a: string, b: string): number {
  const ta = new Set(a.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const tb = new Set(b.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  const union = ta.size + tb.size - inter;
  return union === 0 ? 0 : inter / union;
}

describe("findCandidates — body-aware re-rank", () => {
  it("ranks a body-level near-duplicate above a closer title+summary match", () => {
    const model = buildModel([BODY_MATCH, WEAK, TEXT_ONLY]);
    try {
      const candidates = findCandidates(model, DRAFT);
      const ids = candidates.map((c) => c.id);

      // Both tag-sharing records are surfaced; the text-only hit is gated out.
      expect(ids).toContain(ID_BODY_MATCH);
      expect(ids).toContain(ID_WEAK);
      expect(ids).not.toContain(ID_TEXT_ONLY);

      const bodyMatch = candidates.find((c) => c.id === ID_BODY_MATCH);
      const weak = candidates.find((c) => c.id === ID_WEAK);
      expect(bodyMatch).toBeDefined();
      expect(weak).toBeDefined();

      // Body-aware re-rank puts the true duplicate first.
      expect(candidates[0]?.id).toBe(ID_BODY_MATCH);
      expect(bodyMatch!.similarity).toBeGreaterThan(weak!.similarity);

      // …whereas a naive title+summary-only signal would have ranked the weaker
      // record first — so the body-level overlap is what caught it.
      const draftTS = `${DRAFT.title} ${DRAFT.summary}`;
      const weakTS = titleSummaryJaccard(draftTS, `${WEAK.frontmatter.title} ${WEAK.frontmatter.summary}`);
      const bodyMatchTS = titleSummaryJaccard(
        draftTS,
        `${BODY_MATCH.frontmatter.title} ${BODY_MATCH.frontmatter.summary}`,
      );
      expect(weakTS).toBeGreaterThan(bodyMatchTS);
    } finally {
      model.close();
    }
  });

  it("returns no candidate for a genuinely distinct draft", () => {
    const model = buildModel([BODY_MATCH, WEAK, TEXT_ONLY]);
    try {
      const distinct: CandidateQuery = {
        title: "clinician scheduling",
        summary: "calendar availability windows",
        body: "recurring slots and timezone handling for clinicians",
        repos: ["kry-scheduling"],
        concepts: ["calendar"],
        capabilities: ["availability"],
      };
      expect(findCandidates(model, distinct)).toEqual([]);
    } finally {
      model.close();
    }
  });

  it("scores an identical record at similarity 1 and reports it in `reason`", () => {
    const identical = record(ID_IDENTICAL, { title: "rate limiting", summary: "gateway throttling", ...GATEWAY_TAGS }, SHARED_BODY);
    const model = buildModel([identical]);
    try {
      const candidates = findCandidates(model, DRAFT);
      expect(candidates[0]?.id).toBe(ID_IDENTICAL);
      expect(candidates[0]?.similarity).toBeCloseTo(1, 5);
      for (const candidate of candidates) {
        expect(candidate.similarity).toBeGreaterThanOrEqual(0);
        expect(candidate.similarity).toBeLessThanOrEqual(1);
        expect(candidate.reason).toContain("similarity");
      }
    } finally {
      model.close();
    }
  });

  // Regression: the re-rank tokenizer must treat a snake_case identifier as one
  // token, the same way the search index does (`toMatchExpression`). A candidate
  // that shares the exact identifier `token_bucket` must therefore out-rank one
  // that only mentions the split words `token bucket`. If `tokenize` dropped the
  // underscore both bodies would reduce to {token, bucket} and tie.
  it("keeps snake_case identifiers intact, matching the search tokenizer", () => {
    const draft: CandidateQuery = {
      title: "rate limiting",
      summary: "gateway throttling",
      body: "token_bucket",
      ...GATEWAY_TAGS,
    };
    const exact = record(ID_BODY_MATCH, { title: "rate limiting", summary: "gateway throttling", ...GATEWAY_TAGS }, "token_bucket");
    const split = record(ID_WEAK, { title: "rate limiting", summary: "gateway throttling", ...GATEWAY_TAGS }, "token bucket");
    const model = buildModel([exact, split]);
    try {
      const candidates = findCandidates(model, draft);
      const exactSim = candidates.find((c) => c.id === ID_BODY_MATCH)?.similarity;
      const splitSim = candidates.find((c) => c.id === ID_WEAK)?.similarity;
      expect(exactSim).toBeCloseTo(1, 5);
      expect(exactSim!).toBeGreaterThan(splitSim!);
      expect(candidates[0]?.id).toBe(ID_BODY_MATCH);
    } finally {
      model.close();
    }
  });

  it("returns nothing when the corpus is empty", () => {
    const model = buildModel([]);
    try {
      expect(findCandidates(model, DRAFT)).toEqual([]);
    } finally {
      model.close();
    }
  });

  // Regression: with no draft body, both sides must be scored on title+summary
  // only. Otherwise the draft (title+summary) is compared against a candidate's
  // title+summary+body over asymmetric token sets, systematically penalising the
  // candidate with the longer body and reordering results.
  it("does not penalise a longer-bodied candidate when the draft has no body", () => {
    const short = record(ID_BODY_MATCH, { title: "rate limiting", summary: "gateway throttling", ...GATEWAY_TAGS }, "short body");
    const long = record(
      ID_WEAK,
      { title: "rate limiting", summary: "gateway throttling", ...GATEWAY_TAGS },
      "a considerably longer body with many additional unrelated tokens padding it out further",
    );
    const model = buildModel([short, long]);
    try {
      const { body: _omit, ...draftNoBody } = DRAFT;
      const candidates = findCandidates(model, draftNoBody);
      const shortSim = candidates.find((c) => c.id === ID_BODY_MATCH)?.similarity;
      const longSim = candidates.find((c) => c.id === ID_WEAK)?.similarity;
      // Identical title+summary to the draft ⇒ both score 1, body length ignored.
      expect(shortSim).toBeCloseTo(1, 5);
      expect(longSim).toBeCloseTo(1, 5);
    } finally {
      model.close();
    }
  });
});
