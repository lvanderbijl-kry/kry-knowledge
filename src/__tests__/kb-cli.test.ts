import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs, runKb, formatResult, type KbIO } from "../cli/kb.js";
import { RecordStore } from "../corpus/RecordStore.js";
import { search } from "../search/query.js";
import { SqliteIndex } from "../search/SqliteIndex.js";

describe("parseArgs", () => {
  it("parses a query with repeatable and comma-separated filters", () => {
    const parsed = parseArgs([
      "search",
      "how does",
      "a patient book",
      "--repo",
      "kry-user",
      "--repo",
      "kry-meeting,kry-test-data-generator",
      "--kind",
      "synthesis,evidence",
      "--trust",
      "canonical",
      "--limit",
      "5",
      "--corpus",
      "/tmp/corpus",
      "--json",
    ]);
    expect(parsed.query).toBe("how does a patient book");
    expect(parsed.options.repos).toEqual(["kry-user", "kry-meeting", "kry-test-data-generator"]);
    expect(parsed.options.kind).toEqual(["synthesis", "evidence"]);
    expect(parsed.options.trust).toEqual(["canonical"]);
    expect(parsed.options.limit).toBe(5);
    expect(parsed.corpus).toBe("/tmp/corpus");
    expect(parsed.json).toBe(true);
  });

  it("rejects an unknown command and a bad --kind", () => {
    expect(() => parseArgs(["frobnicate"])).toThrow();
    expect(() => parseArgs(["search", "x", "--kind", "map"])).toThrow();
    expect(() => parseArgs(["search", "x", "--limit"])).toThrow();
  });

  it("rejects an unknown --kind and an unknown --trust", () => {
    expect(() => parseArgs(["search", "x", "--kind", "raw"])).toThrow();
    expect(() => parseArgs(["search", "x", "--kind", "2"])).toThrow();
    expect(() => parseArgs(["search", "x", "--trust", "verified"])).toThrow();
  });

  it("case-normalises a valid --kind and --trust value", () => {
    expect(parseArgs(["search", "x", "--kind", "Synthesis"]).options.kind).toEqual(["synthesis"]);
    expect(parseArgs(["search", "x", "--trust", "Canonical"]).options.trust).toEqual(["canonical"]);
  });

  it("defaults to excluding superseded records; --include-superseded opts in", () => {
    expect(parseArgs(["search", "x"]).options.includeSuperseded).toBeUndefined();
    expect(parseArgs(["search", "x", "--include-superseded"]).options.includeSuperseded).toBe(true);
  });
});

describe("formatResult", () => {
  it("prints pointers and matching index entries, never bodies", () => {
    const index = SqliteIndex.build([
      {
        frontmatter: {
          id: "01J9Z6H8Q0X4K3M2N1P5R7T9V0",
          title: "Booking a video meeting",
          summary: "How a patient books a video appointment.",
          kind: "synthesis",
          trust: "canonical",
          repos: ["kry-meeting"],
          concepts: ["booking-flow"],
          capabilities: ["scheduling"],
          aliases: [],
          citations: [],
          author: "agent:test",
          created: "2026-07-01",
          last_verified: "2026-07-01",
        },
        body: "The booking service reserves a clinician slot.\n",
      },
    ]);
    const text = formatResult(search(index, "booking"));
    index.close();
    expect(text).toContain("Booking a video meeting");
    expect(text).toContain("How a patient books a video appointment.");
    expect(text).toContain("records/01J9Z6H8Q0X4K3M2N1P5R7T9V0.md");
    expect(text).toContain("Matching index entries");
    expect(text).not.toContain("reserves a clinician slot");
  });

  it("labels a filter-only query as (no query), not (all records)", () => {
    const index = SqliteIndex.build([
      {
        frontmatter: {
          id: "01J9Z6H8Q0X4K3M2N1P5R7T9V0",
          title: "Booking a video meeting",
          summary: "How a patient books a video appointment.",
          kind: "synthesis",
          trust: "canonical",
          repos: ["kry-meeting"],
          concepts: ["booking-flow"],
          capabilities: ["scheduling"],
          aliases: [],
          citations: [],
          author: "agent:test",
          created: "2026-07-01",
          last_verified: "2026-07-01",
        },
        body: "The booking service reserves a clinician slot.\n",
      },
    ]);
    const text = formatResult(search(index, "", { repos: ["kry-meeting"] }));
    index.close();
    expect(text).toContain("(no query)");
    expect(text).not.toContain("(all records)");
  });
});

describe("runKb (end to end over a real corpus dir)", () => {
  function seededCorpus(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kb-cli-"));
    let n = 0;
    const store = new RecordStore(root, {
      ulid: () => `01J9Z6H8Q0X4K3M2N1P5R7T${String(n++).padStart(2, "0")}A`,
    });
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
      "The booking service reserves a slot.\n",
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
        author: "agent:test",
      },
      "IDOR checks enforce ownership.\n",
    );
    return root;
  }

  function capture(argv: string[]): { code: number; out: string; err: string } {
    const outLines: string[] = [];
    const errLines: string[] = [];
    const io: KbIO = {
      out: (l) => outLines.push(l),
      err: (l) => errLines.push(l),
    };
    const code = runKb(argv, io);
    return { code, out: outLines.join("\n"), err: errLines.join("\n") };
  }

  it("prints a JSON tier-1 slice for a keyword query against the corpus", () => {
    const root = seededCorpus();
    try {
      const { code, out } = capture(["search", "booking", "--corpus", root, "--json"]);
      expect(code).toBe(0);
      const result = JSON.parse(out);
      expect(result.total).toBe(1);
      expect(result.pointers[0].title).toBe("Booking a video meeting");
      expect(result.pointers[0]).not.toHaveProperty("body");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("narrows results with a capability filter", () => {
    const root = seededCorpus();
    try {
      const { code, out } = capture([
        "search",
        "",
        "--capability",
        "access-control",
        "--corpus",
        root,
        "--json",
      ]);
      expect(code).toBe(0);
      const result = JSON.parse(out);
      expect(result.total).toBe(1);
      expect(result.pointers[0].capabilities).toEqual(["access-control"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits non-zero and prints usage on a bad invocation", () => {
    const { code, err } = capture(["--nonsense"]);
    expect(code).toBe(2);
    expect(err).toContain("Usage: kb search");
  });
});
