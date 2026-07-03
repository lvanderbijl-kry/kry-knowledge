import { describe, it, expect } from "vitest";
import type { KnowledgeRecord } from "../corpus/schema.js";
import { liveRecords, supersededIds } from "../corpus/supersede.js";

// ULIDs only need to be distinct and well-formed here; the supersede logic is
// purely about the `supersedes` edges, never about ordering by id.
const ID = {
  a: "01J9Z6H8Q0X4K3M2N1P5R7T9V0",
  b: "01J9Z6H8Q0X4K3M2N1P5R7T9V1",
  c: "01J9Z6H8Q0X4K3M2N1P5R7T9V2",
  absent: "01J9Z6H8Q0X4K3M2N1P5R7T9VZ",
} as const;

function rec(id: string, supersedes?: string): KnowledgeRecord {
  return {
    frontmatter: {
      id,
      title: `Record ${id.slice(-2)}`,
      summary: "s",
      kind: "synthesis",
      trust: "proposed",
      repos: ["kry-user"],
      concepts: ["patient-user-link"],
      capabilities: ["access-control"],
      aliases: [],
      citations: [],
      author: "agent:test",
      created: "2026-07-03",
      last_verified: "2026-07-03",
      ...(supersedes ? { supersedes } : {}),
    },
    body: "b\n",
  };
}

const liveIds = (records: KnowledgeRecord[]) => liveRecords(records).map((r) => r.frontmatter.id);

describe("supersededIds / liveRecords", () => {
  it("marks a directly superseded record as not live", () => {
    const records = [rec(ID.a), rec(ID.b, ID.a)]; // B supersedes A
    expect(supersededIds(records)).toEqual(new Set([ID.a]));
    expect(liveIds(records)).toEqual([ID.b]);
  });

  it("follows a chain to the newest: only the head survives", () => {
    // A ← B ← C  (C supersedes B, B supersedes A)
    const records = [rec(ID.a), rec(ID.b, ID.a), rec(ID.c, ID.b)];
    expect(supersededIds(records)).toEqual(new Set([ID.a, ID.b]));
    expect(liveIds(records)).toEqual([ID.c]);
  });

  it("does not hang on a supersede cycle, and drops every node in it", () => {
    // A ⇄ B  (A supersedes B, B supersedes A) — both are superseded targets.
    const records = [rec(ID.a, ID.b), rec(ID.b, ID.a)];
    expect(supersededIds(records)).toEqual(new Set([ID.a, ID.b]));
    expect(liveIds(records)).toEqual([]);
  });

  it("drops a self-superseding record", () => {
    const records = [rec(ID.a, ID.a)];
    expect(liveIds(records)).toEqual([]);
  });

  it("ignores a dangling target (superseding an absent id)", () => {
    const records = [rec(ID.a, ID.absent)]; // nothing named `absent` is present
    expect(liveIds(records)).toEqual([ID.a]);
  });

  it("preserves input order among live records", () => {
    const records = [rec(ID.c), rec(ID.a), rec(ID.b, ID.a)]; // B supersedes A
    expect(liveIds(records)).toEqual([ID.c, ID.b]);
  });
});
