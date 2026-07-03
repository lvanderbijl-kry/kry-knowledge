// Shared fixture corpus for the read-path tests (ReadModel, MCP dispatch, and the
// HTTP read API). Records are built straight from frontmatter — no git, no disk —
// so the tests exercise the read surface deterministically against a known set.
//
// Not a `*.test.ts` file, so vitest's `src/**/*.test.ts` glob never runs it as a
// suite; it is imported by the suites that need the corpus.

import type { KnowledgeRecord } from "../corpus/schema.js";

/** Reference "today" the fixtures' staleness is computed against. */
export const AS_OF = "2026-07-03";

/** Build a record from frontmatter overrides, filling in sensible defaults. */
export function rec(
  id: string,
  over: Partial<KnowledgeRecord["frontmatter"]> = {},
): KnowledgeRecord {
  return {
    frontmatter: {
      id,
      title: `Record ${id.slice(-2)}`,
      summary: "A summary.",
      kind: "synthesis",
      trust: "proposed",
      repos: ["kry-user"],
      concepts: ["patient-user-link"],
      capabilities: ["access-control"],
      aliases: [],
      citations: [],
      author: "agent:test",
      created: "2026-01-02",
      last_verified: "2026-01-02",
      ...over,
    },
    body: `Body of ${id}.\n`,
  };
}

// ── ids (Crockford base32 ULIDs, 26 chars) ──────────────────────────────────────

export const ID_FRESH_CANONICAL = "01J9Z6H8Q0X4K3M2N1P5R7T9V0";
export const ID_STALE_LIVE = "01J9Z6H8Q0X4K3M2N1P5R7T9V1";
export const ID_MULTI = "01J9Z6H8Q0X4K3M2N1P5R7T9V2";
export const ID_OLD = "01J9Z6H8Q0X4K3M2N1P5R7T9V3";
export const ID_NEW = "01J9Z6H8Q0X4K3M2N1P5R7T9V4";
export const ID_TIE_PROPOSED = "01J9Z6H8Q0X4K3M2N1P5R7T9V5";
export const ID_TIE_CANONICAL = "01J9Z6H8Q0X4K3M2N1P5R7T9V6";

/**
 * The fixture corpus. Covers, against {@link AS_OF} = 2026-07-03:
 *   • a fresh single-repo (L2) canonical record and a *stale* live one (staleness);
 *   • a multi-repo (L3) record under the `booking` capability (L3 reverse lookup);
 *   • a supersede chain (OLD superseded by NEW) for supersede-exclusion;
 *   • a text-identical proposed/canonical pair for trust ranking.
 */
export const FIXTURE_RECORDS: readonly KnowledgeRecord[] = [
  rec(ID_FRESH_CANONICAL, {
    title: "Access control in kry-user",
    summary: "How kry-user enforces patient access.",
    trust: "canonical",
    repos: ["kry-user"],
    concepts: ["patient-user-link"],
    capabilities: ["access-control"],
    last_verified: "2026-06-01", // L2 TTL 6mo → stale_after 2026-12-01 (fresh)
  }),
  rec(ID_STALE_LIVE, {
    title: "Legacy access note",
    summary: "An old, still-live note about access.",
    trust: "proposed",
    repos: ["kry-user"],
    concepts: ["patient-user-link"],
    capabilities: ["access-control"],
    last_verified: "2024-01-01", // L2 TTL 6mo → stale_after 2024-07-01 (STALE)
  }),
  rec(ID_MULTI, {
    title: "Booking across services",
    summary: "The booking flow spanning kry-user and kry-meeting.",
    trust: "proposed",
    repos: ["kry-user", "kry-meeting"],
    concepts: ["booking-flow"],
    capabilities: ["booking"],
    last_verified: "2026-06-01", // L3 TTL 3mo → stale_after 2026-09-01 (fresh)
  }),
  rec(ID_OLD, {
    title: "Superseded access note",
    summary: "Replaced access note about kry-user.",
    trust: "proposed",
    repos: ["kry-user"],
    concepts: ["patient-user-link"],
    capabilities: ["access-control"],
    last_verified: "2025-02-01",
  }),
  rec(ID_NEW, {
    title: "Current access note",
    summary: "Current access note about kry-user.",
    trust: "canonical",
    repos: ["kry-user"],
    concepts: ["patient-user-link"],
    capabilities: ["access-control"],
    last_verified: "2026-06-10",
    supersedes: ID_OLD,
  }),
  rec(ID_TIE_PROPOSED, {
    title: "Payment retry logic",
    summary: "Payment retry logic and dunning.",
    trust: "proposed",
    repos: ["kry-billing"],
    concepts: ["invoicing"],
    capabilities: ["payments"],
    last_verified: "2026-06-01",
  }),
  rec(ID_TIE_CANONICAL, {
    title: "Payment retry logic",
    summary: "Payment retry logic and dunning.",
    trust: "canonical",
    repos: ["kry-billing"],
    concepts: ["invoicing"],
    capabilities: ["payments"],
    last_verified: "2026-06-01",
  }),
];
