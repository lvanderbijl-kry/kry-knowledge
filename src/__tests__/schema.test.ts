import { describe, it, expect } from "vitest";
import {
  parseRecord,
  serializeRecord,
  splitFrontmatter,
  RecordParseError,
  type KnowledgeRecord,
} from "../corpus/schema.js";
import { Vocabulary } from "../corpus/Vocabulary.js";

const VALID = `---
id: 01J9Z6H8Q0X4K3M2N1P5R7T9V0
title: User ↔ Patient link & the M:N migration
summary: How patients link to user accounts; the read-side 1:1 assumption.
kind: synthesis
trust: proposed
repos:
  - kry-user
  - kry-meeting
concepts:
  - patient-user-link
  - self-patient
capabilities:
  - access-control
aliases:
  - child m:n
  - users_patients
citations:
  - ref: "kry-user/src/SelectPatientQuery.java:142"
    snapshot_sha: ab12cd34
    captured: 2026-07-02
author: agent:unit-test
created: 2026-07-02
last_verified: 2026-07-02
---
The user↔patient link is read as 1:1 today, but the M:N migration breaks that.
`;

describe("parseRecord", () => {
  it("parses valid frontmatter into typed fields", () => {
    const { frontmatter, body } = parseRecord(VALID);
    expect(frontmatter.id).toBe("01J9Z6H8Q0X4K3M2N1P5R7T9V0");
    expect(frontmatter.kind).toBe("synthesis");
    expect(frontmatter.trust).toBe("proposed");
    expect(frontmatter.repos).toEqual(["kry-user", "kry-meeting"]);
    expect(frontmatter.concepts).toEqual(["patient-user-link", "self-patient"]);
    expect(frontmatter.citations[0]).toEqual({
      ref: "kry-user/src/SelectPatientQuery.java:142",
      snapshot_sha: "ab12cd34",
      captured: "2026-07-02",
    });
    expect(frontmatter.supersedes).toBeUndefined();
    expect(body).toContain("M:N migration breaks that");
  });

  it("defaults optional aliases/citations to empty arrays when omitted", () => {
    const md = `---
id: 01J9Z6H8Q0X4K3M2N1P5R7T9V0
title: Minimal
summary: A synthesis note with no citations.
kind: synthesis
trust: canonical
repos: []
concepts: []
capabilities: []
author: agent:research
created: 2026-07-02
last_verified: 2026-07-02
---
body
`;
    const { frontmatter } = parseRecord(md);
    expect(frontmatter.aliases).toEqual([]);
    expect(frontmatter.citations).toEqual([]);
  });

  it("rejects a missing required field with a clear error", () => {
    const missingSummary = VALID.replace(
      /summary: .*\n/,
      "",
    );
    expect(() => parseRecord(missingSummary)).toThrow(RecordParseError);
    expect(() => parseRecord(missingSummary)).toThrow(/summary/);
  });

  it("rejects an unknown frontmatter key (strict schema)", () => {
    const extra = VALID.replace("kind: synthesis\n", "kind: synthesis\nbogus: nope\n");
    expect(() => parseRecord(extra)).toThrow(/bogus|unrecognized/i);
  });

  it("accepts the two record kinds (detail axis)", () => {
    for (const kind of ["synthesis", "evidence"]) {
      const md = VALID.replace("kind: synthesis", `kind: ${kind}`);
      expect(parseRecord(md).frontmatter.kind).toBe(kind);
    }
  });

  it("rejects an unknown kind", () => {
    const badKind = VALID.replace("kind: synthesis", "kind: raw");
    expect(() => parseRecord(badKind)).toThrow(/kind/);
  });

  it("rejects the legacy `tier` field (replaced by `kind`)", () => {
    // A record still carrying the old conflated `tier` axis is now an unknown key.
    const legacy = VALID.replace("kind: synthesis", "tier: 2");
    expect(() => parseRecord(legacy)).toThrow(RecordParseError);
    // …and it fails because `kind` is now required and `tier` is unrecognized.
    expect(() => parseRecord(legacy)).toThrow(/kind|tier|unrecognized/i);
  });

  it("rejects an email-shaped author (no PII in the corpus)", () => {
    const emailAuthor = VALID.replace("author: agent:unit-test", "author: person@example.com");
    expect(() => parseRecord(emailAuthor)).toThrow(RecordParseError);
    expect(() => parseRecord(emailAuthor)).toThrow(/author/);
  });

  it("rejects a malformed id (not a ULID)", () => {
    const badId = VALID.replace(/id: .*/, "id: not-a-ulid");
    expect(() => parseRecord(badId)).toThrow(/id must be a ULID/);
  });

  it("rejects a non-ISO date", () => {
    const badDate = VALID.replace("created: 2026-07-02", "created: 02/07/2026");
    expect(() => parseRecord(badDate)).toThrow(/created/);
  });

  it("throws when there is no frontmatter block", () => {
    expect(() => parseRecord("just some markdown, no frontmatter")).toThrow(
      RecordParseError,
    );
  });

  it("throws on invalid YAML in the frontmatter", () => {
    const badYaml = `---
id: [unclosed
---
body
`;
    expect(() => parseRecord(badYaml)).toThrow(/YAML/i);
  });
});

describe("vocabulary-aware parsing", () => {
  const vocab = Vocabulary.loadSeed();

  it("accepts records whose tags are all canonical slugs", () => {
    expect(() => parseRecord(VALID, { vocabulary: vocab })).not.toThrow();
  });

  it("rejects an unknown concept slug with a clear error", () => {
    const bad = VALID.replace("  - self-patient", "  - made-up-concept");
    expect(() => parseRecord(bad, { vocabulary: vocab })).toThrow(
      /unknown concept slug/,
    );
  });

  it("rejects an unknown capability slug", () => {
    const bad = VALID.replace("  - access-control", "  - teleportation");
    expect(() => parseRecord(bad, { vocabulary: vocab })).toThrow(
      /unknown capability slug/,
    );
  });
});

describe("serializeRecord", () => {
  it("round-trips: parse → serialize → parse is stable", () => {
    const record = parseRecord(VALID);
    const roundTripped = parseRecord(serializeRecord(record));
    expect(roundTripped.frontmatter).toEqual(record.frontmatter);
    expect(roundTripped.body).toEqual(record.body);
  });

  it("produces a document that begins with a frontmatter fence", () => {
    const record: KnowledgeRecord = parseRecord(VALID);
    const serialized = serializeRecord(record);
    expect(serialized.startsWith("---\n")).toBe(true);
    const { body } = splitFrontmatter(serialized);
    expect(body).toEqual(record.body);
  });
});
