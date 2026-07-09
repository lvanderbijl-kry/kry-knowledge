// PII CI linter tests (work issue #28): the corpus-wide backstop that re-scans every
// committed record for email/phone PII. Exercised over real on-disk fixture corpora
// (one clean, one with seeded PII) built via RecordStore — the same writer the corpus
// uses — plus a couple of records written directly to disk to prove the net catches
// what bypasses the write-time gate (email-shaped author, malformed envelope).

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { lintCorpusPii, runPiiLint, type PiiLintIO } from "../lint/piiLint.js";
import { RecordStore } from "../corpus/RecordStore.js";
import { CORPUS_LAYOUT } from "../corpus/layout.js";

/** A fresh temp corpus dir, cleaned up by the caller. */
function tempCorpus(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pii-lint-"));
}

/** Deterministic-id store over `root` (ULIDs so record filenames are stable). */
function storeFor(root: string): RecordStore {
  let n = 0;
  return new RecordStore(root, {
    ulid: () => `01J9Z6H8Q0X4K3M2N1P5R7T${String(n++).padStart(2, "0")}A`,
    now: () => new Date("2026-07-08T00:00:00Z"),
  });
}

/** Write a raw record file straight to `records/`, bypassing the write-time gate. */
function writeRawRecord(root: string, name: string, markdown: string): string {
  const dir = path.join(root, CORPUS_LAYOUT.records);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, markdown, "utf8");
  return `${CORPUS_LAYOUT.records}/${name}`;
}

function withCorpus(build: (root: string) => void, assert: (root: string) => void): void {
  const root = tempCorpus();
  try {
    build(root);
    assert(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("lintCorpusPii", () => {
  it("passes a clean corpus", () => {
    withCorpus(
      (root) => {
        const store = storeFor(root);
        store.append(
          {
            title: "Booking a video meeting",
            summary: "How a patient books a video appointment.",
            kind: "synthesis",
            trust: "canonical",
            repos: ["kry-meeting"],
            concepts: ["booking-flow"],
            capabilities: ["scheduling"],
            author: "agent:test",
          },
          "The booking service reserves a clinician slot.\n",
        );
        store.append(
          {
            title: "Record access authorization",
            summary: "Who may read a patient's records.",
            kind: "evidence",
            trust: "proposed",
            repos: ["kry-user"],
            concepts: ["self-patient"],
            capabilities: ["access-control"],
            author: "user:opaque-42",
          },
          "IDOR checks enforce ownership.\n",
        );
      },
      (root) => {
        const result = lintCorpusPii(root);
        expect(result.clean).toBe(true);
        expect(result.filesScanned).toBe(2);
        expect(result.findings).toEqual([]);
      },
    );
  });

  it("treats a corpus with no records/ directory as clean", () => {
    withCorpus(
      () => {
        /* nothing written */
      },
      (root) => {
        const result = lintCorpusPii(root);
        expect(result.clean).toBe(true);
        expect(result.filesScanned).toBe(0);
      },
    );
  });

  it("fails on an email in a record body, naming file + field/kind but never the value", () => {
    withCorpus(
      (root) => {
        storeFor(root).append(
          {
            title: "On-call rota",
            summary: "Who to page for the booking service.",
            kind: "evidence",
            trust: "proposed",
            repos: ["kry-meeting"],
            concepts: ["booking-flow"],
            capabilities: ["scheduling"],
            author: "agent:test",
          },
          // The write-time gate would reject this; here we assume it slipped through
          // (e.g. a direct commit) and prove the backstop catches it.
          "Escalate to jane.doe@example.com out of hours.\n",
        );
      },
      (root) => {
        const result = lintCorpusPii(root);
        expect(result.clean).toBe(false);
        expect(result.findings).toEqual([
          { file: "records/01J9Z6H8Q0X4K3M2N1P5R7T00A.md", field: "body", kind: "email" },
        ]);
        // The value must never appear anywhere in the result.
        expect(JSON.stringify(result)).not.toContain("jane.doe");
      },
    );
  });

  it("fails on a phone number in the summary", () => {
    withCorpus(
      (root) => {
        storeFor(root).append(
          {
            title: "Support line",
            summary: "Reach the desk on +46 70 123 45 67.",
            kind: "evidence",
            trust: "proposed",
            repos: ["kry-user"],
            concepts: ["self-patient"],
            capabilities: ["access-control"],
            author: "agent:test",
          },
          "Body without contact details.\n",
        );
      },
      (root) => {
        const result = lintCorpusPii(root);
        expect(result.findings).toEqual([
          { file: "records/01J9Z6H8Q0X4K3M2N1P5R7T00A.md", field: "summary", kind: "phone-number" },
        ]);
      },
    );
  });

  it("fails an email-shaped author (bypassing the schema's opaque-author check)", () => {
    withCorpus(
      (root) => {
        // Written raw: the schema would reject an email-shaped author, so this can only
        // reach the corpus by bypassing the write path — exactly what the backstop is for.
        writeRawRecord(
          root,
          "01J9Z6H8Q0X4K3M2N1P5R7T00A.md",
          [
            "---",
            "id: 01J9Z6H8Q0X4K3M2N1P5R7T00A",
            "title: Booking flow",
            "summary: How booking works.",
            "kind: synthesis",
            "trust: proposed",
            "repos: [kry-meeting]",
            "concepts: [booking-flow]",
            "capabilities: [scheduling]",
            "aliases: []",
            "citations: []",
            "author: jane.doe@kry.se",
            "created: 2026-07-08",
            "last_verified: 2026-07-08",
            "---",
            "Clean body.",
            "",
          ].join("\n"),
        );
      },
      (root) => {
        const result = lintCorpusPii(root);
        expect(result.findings).toEqual([
          { file: "records/01J9Z6H8Q0X4K3M2N1P5R7T00A.md", field: "author", kind: "email" },
        ]);
        expect(JSON.stringify(result)).not.toContain("jane.doe");
      },
    );
  });

  it("fails an author handle smuggled into a citation ref", () => {
    withCorpus(
      (root) => {
        writeRawRecord(
          root,
          "01J9Z6H8Q0X4K3M2N1P5R7T00A.md",
          [
            "---",
            "id: 01J9Z6H8Q0X4K3M2N1P5R7T00A",
            "title: Access control",
            "summary: Who may read records.",
            "kind: evidence",
            "trust: proposed",
            "repos: [kry-user]",
            "concepts: [self-patient]",
            "capabilities: [access-control]",
            "aliases: []",
            "citations:",
            "  - ref: authored-by ops@kry.se",
            "    snapshot_sha: abc123",
            "    captured: 2026-07-08",
            "author: agent:test",
            "created: 2026-07-08",
            "last_verified: 2026-07-08",
            "---",
            "Body.",
            "",
          ].join("\n"),
        );
      },
      (root) => {
        const result = lintCorpusPii(root);
        expect(result.findings).toEqual([
          {
            file: "records/01J9Z6H8Q0X4K3M2N1P5R7T00A.md",
            field: "citations[0].ref",
            kind: "email",
          },
        ]);
      },
    );
  });

  it("does not false-positive on a git snapshot_sha or ISO dates", () => {
    withCorpus(
      (root) => {
        // A long digit-run in snapshot_sha / an ISO date must not trip the phone heuristic:
        // those fields are deliberately not scanned.
        writeRawRecord(
          root,
          "01J9Z6H8Q0X4K3M2N1P5R7T00A.md",
          [
            "---",
            "id: 01J9Z6H8Q0X4K3M2N1P5R7T00A",
            "title: Snapshot handling",
            "summary: How snapshots are captured.",
            "kind: evidence",
            "trust: proposed",
            "repos: [kry-user]",
            "concepts: [self-patient]",
            "capabilities: [access-control]",
            "aliases: []",
            "citations:",
            "  - ref: kry-user/src/Handler.java:1234",
            "    snapshot_sha: '1234567890123456'",
            "    captured: 2026-07-08",
            "author: agent:test",
            "created: 2026-07-08",
            "last_verified: 2026-07-08",
            "---",
            "As of 2026-07-03 the handler binds port 8080.",
            "",
          ].join("\n"),
        );
      },
      (root) => {
        expect(lintCorpusPii(root).clean).toBe(true);
      },
    );
  });

  it("still scans a record whose frontmatter envelope is malformed", () => {
    withCorpus(
      (root) => {
        // No closing `---`: splitFrontmatter can't parse it, so the whole file is scanned.
        writeRawRecord(
          root,
          "01J9Z6H8Q0X4K3M2N1P5R7T00A.md",
          "not a real frontmatter block\ncall +46701234567 for help\n",
        );
      },
      (root) => {
        const result = lintCorpusPii(root);
        expect(result.findings).toEqual([
          { file: "records/01J9Z6H8Q0X4K3M2N1P5R7T00A.md", field: "content", kind: "phone-number" },
        ]);
      },
    );
  });

  it("scans a human-authored field that parsed to a schema-invalid YAML type", () => {
    withCorpus(
      (root) => {
        // `author` as an array and `title` as a mapping are both valid YAML but
        // violate the record schema. A plain `typeof === "string"` gate would skip
        // them; the backstop must still descend into their string leaves.
        writeRawRecord(
          root,
          "01J9Z6H8Q0X4K3M2N1P5R7T00A.md",
          [
            "---",
            "id: 01J9Z6H8Q0X4K3M2N1P5R7T00A",
            "title:",
            "  text: Ping ops@kry.se",
            "summary: Clean summary.",
            "kind: evidence",
            "trust: proposed",
            "repos: [kry-user]",
            "concepts: [self-patient]",
            "capabilities: [access-control]",
            "aliases: []",
            "citations: []",
            "author: [jane.doe@kry.se]",
            "created: 2026-07-08",
            "last_verified: 2026-07-08",
            "---",
            "Clean body.",
            "",
          ].join("\n"),
        );
      },
      (root) => {
        const result = lintCorpusPii(root);
        expect(result.clean).toBe(false);
        expect(result.findings).toEqual([
          { file: "records/01J9Z6H8Q0X4K3M2N1P5R7T00A.md", field: "title.text", kind: "email" },
          { file: "records/01J9Z6H8Q0X4K3M2N1P5R7T00A.md", field: "author[0]", kind: "email" },
        ]);
        expect(JSON.stringify(result)).not.toContain("jane.doe");
        expect(JSON.stringify(result)).not.toContain("ops@kry.se");
      },
    );
  });

  it("falls back to raw text when the top-level frontmatter parses to a scalar", () => {
    withCorpus(
      (root) => {
        // Valid YAML, but the whole frontmatter block is a bare scalar — there's no
        // `record["title"]` etc. to extract, so the fallback must scan it wholesale.
        writeRawRecord(
          root,
          "01J9Z6H8Q0X4K3M2N1P5R7T00A.md",
          ["---", "just a note, contact jane.doe@kry.se for details", "---", "Clean body.", ""].join("\n"),
        );
      },
      (root) => {
        const result = lintCorpusPii(root);
        expect(result.clean).toBe(false);
        expect(result.findings).toEqual([
          { file: "records/01J9Z6H8Q0X4K3M2N1P5R7T00A.md", field: "frontmatter", kind: "email" },
        ]);
        expect(JSON.stringify(result)).not.toContain("jane.doe");
      },
    );
  });

  it("falls back to raw text when the top-level frontmatter parses to an array", () => {
    withCorpus(
      (root) => {
        // Valid YAML, but the top-level value is a list, not a mapping — `typeof []
        // === "object"` would otherwise sneak past the mapping check with every
        // `record[key]` lookup silently `undefined`.
        writeRawRecord(
          root,
          "01J9Z6H8Q0X4K3M2N1P5R7T00A.md",
          ["---", "- jane.doe@kry.se", "- some other item", "---", "Clean body.", ""].join("\n"),
        );
      },
      (root) => {
        const result = lintCorpusPii(root);
        expect(result.clean).toBe(false);
        expect(result.findings).toEqual([
          { file: "records/01J9Z6H8Q0X4K3M2N1P5R7T00A.md", field: "frontmatter", kind: "email" },
        ]);
        expect(JSON.stringify(result)).not.toContain("jane.doe");
      },
    );
  });

  it("reports every offending record in a mixed corpus", () => {
    withCorpus(
      (root) => {
        const store = storeFor(root);
        store.append(
          {
            title: "Clean record",
            summary: "Nothing sensitive here.",
            kind: "synthesis",
            trust: "canonical",
            repos: ["kry-meeting"],
            concepts: ["booking-flow"],
            capabilities: ["scheduling"],
            author: "agent:test",
          },
          "All clear.\n",
        );
        store.append(
          {
            title: "Leaky record",
            summary: "Ping admin@kry.se for access.",
            kind: "evidence",
            trust: "proposed",
            repos: ["kry-user"],
            concepts: ["self-patient"],
            capabilities: ["access-control"],
            author: "agent:test",
          },
          "All clear here too.\n",
        );
      },
      (root) => {
        const result = lintCorpusPii(root);
        expect(result.filesScanned).toBe(2);
        expect(result.findings).toEqual([
          { file: "records/01J9Z6H8Q0X4K3M2N1P5R7T01A.md", field: "summary", kind: "email" },
        ]);
      },
    );
  });
});

describe("runPiiLint (CLI)", () => {
  function capture(argv: string[]): { code: number; out: string; err: string } {
    const outLines: string[] = [];
    const errLines: string[] = [];
    const io: PiiLintIO = {
      out: (l) => outLines.push(l),
      err: (l) => errLines.push(l),
    };
    const code = runPiiLint(argv, io);
    return { code, out: outLines.join("\n"), err: errLines.join("\n") };
  }

  it("exits 0 and reports a clean corpus", () => {
    withCorpus(
      (root) => {
        storeFor(root).append(
          {
            title: "Clean",
            summary: "Nothing to see.",
            kind: "synthesis",
            trust: "canonical",
            repos: ["kry-meeting"],
            concepts: ["booking-flow"],
            capabilities: ["scheduling"],
            author: "agent:test",
          },
          "Clean body.\n",
        );
      },
      (root) => {
        const { code, out } = capture([root]);
        expect(code).toBe(0);
        expect(out).toContain("clean");
        expect(out).toContain("1 record");
      },
    );
  });

  it("exits 1 and prints the file + field/kind (never the value) on PII", () => {
    withCorpus(
      (root) => {
        storeFor(root).append(
          {
            title: "Leaky",
            summary: "Mail admin@kry.se.",
            kind: "evidence",
            trust: "proposed",
            repos: ["kry-user"],
            concepts: ["self-patient"],
            capabilities: ["access-control"],
            author: "agent:test",
          },
          "Body.\n",
        );
      },
      (root) => {
        const { code, err } = capture([root]);
        expect(code).toBe(1);
        expect(err).toContain("FAILED");
        expect(err).toContain("summary: email");
        expect(err).toContain("records/");
        expect(err).not.toContain("admin@kry.se");
      },
    );
  });

  it("prints usage on --help and rejects too many args", () => {
    expect(capture(["--help"]).code).toBe(0);
    expect(capture(["--help"]).out).toContain("Usage: lint:pii");
    expect(capture(["a", "b"]).code).toBe(2);
  });
});
