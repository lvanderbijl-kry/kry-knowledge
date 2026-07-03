// supersede.ts — supersede resolution shared by the read path (`query.ts`) and the
// artifact generators. `supersedes` is authoritative: once a record supersedes
// another, the older record is history, and the corpus presents the current best
// claim by default (see docs/PLAN.md §2 — `supersedes` is a first-class field).

import type { KnowledgeRecord } from "./schema.js";

/**
 * The ids of records that are **superseded** — an id is superseded when some
 * *other* record in the set declares it as its `supersedes` target. The record
 * that supersedes it stands in for it; along a chain A ← B ← C (C supersedes B,
 * B supersedes A) both A and B are superseded, so only the newest, C, is live.
 *
 * Liveness only asks "does anything supersede me?", so this is a single pass over
 * the `supersedes` edges rather than a forward walk to the newest — and that is
 * exactly what makes it cycle-safe. A cycle (A supersedes B and B supersedes A)
 * marks *both* nodes as superseded, and a self-supersede (a record whose
 * `supersedes` is its own id) marks itself: neither can loop or hang, and neither
 * survives as live. A dangling target (superseding an id not present in the set)
 * is harmless — the missing record simply isn't there to exclude.
 */
export function supersededIds(records: readonly KnowledgeRecord[]): Set<string> {
  const superseded = new Set<string>();
  for (const record of records) {
    const target = record.frontmatter.supersedes;
    if (target !== undefined) superseded.add(target);
  }
  return superseded;
}

/**
 * The live records: those no other record supersedes — the head of each supersede
 * chain. Input order is preserved so callers keep their own ordering (generators
 * sort by id afterwards). Equivalent to following every chain forward to its
 * newest record and keeping only those, but without a walk that a cycle could hang.
 */
export function liveRecords(records: readonly KnowledgeRecord[]): KnowledgeRecord[] {
  const superseded = supersededIds(records);
  return records.filter((record) => !superseded.has(record.frontmatter.id));
}
