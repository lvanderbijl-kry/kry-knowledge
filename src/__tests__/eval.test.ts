import { describe, it, expect } from "vitest";
import { SqliteIndex } from "../search/SqliteIndex.js";
import { recordPath } from "../search/SqliteIndex.js";
import type { KnowledgeRecord } from "../corpus/schema.js";
import { evaluate, evaluateQuestion, type SourceMap } from "../eval/evaluate.js";
import type { Question } from "../eval/questions.js";
import { renderReport } from "../eval/report.js";
import type { ImportResult } from "../import/importer.js";

let seq = 0;
function rec(over: Partial<KnowledgeRecord["frontmatter"]> & { body: string }): KnowledgeRecord {
  const id = `01J9Z6H8Q0X4K3M2N1P5R7T9${String(seq++).padStart(2, "0")}`;
  const { body, ...fm } = over;
  return {
    frontmatter: {
      id,
      title: fm.title ?? "Untitled",
      summary: fm.summary ?? "s",
      kind: fm.kind ?? "synthesis",
      trust: fm.trust ?? "canonical",
      repos: fm.repos ?? [],
      concepts: fm.concepts ?? [],
      capabilities: fm.capabilities ?? [],
      aliases: fm.aliases ?? [],
      citations: [],
      author: "t",
      created: "2026-07-02",
      last_verified: "2026-07-02",
    },
    body,
  };
}

const A = rec({ title: "Alpha", body: "alpha booking patient", capabilities: ["access-control"] });
const B = rec({ title: "Beta", body: "beta prose" });
const C = rec({ title: "Gamma", body: "alpha gamma prose", capabilities: ["access-control"] });

const index = SqliteIndex.build([A, B, C]);
const CORPORA = ["corpus-a", "corpus-b"];
const sources: SourceMap = new Map([
  [A.frontmatter.id, "corpus-a/doc1.md"],
  [B.frontmatter.id, "corpus-a/doc2.md"],
  [C.frontmatter.id, "corpus-b/doc3.md"],
]);

describe("evaluateQuestion", () => {
  it("passes when the expected doc resolves within the top-K", () => {
    const q: Question = { id: "m", cls: "narrow", query: "alpha", expect: ["corpus-a/doc1.md"], note: "" };
    const r = evaluateQuestion(index, q, sources, CORPORA);
    expect(r.pass).toBe(true);
    expect(r.matched[0]).toEqual({ source: "corpus-a/doc1.md", rank: expect.any(Number) });
    expect(r.missing).toEqual([]);
  });

  it("fails and lists the missing doc when the query matches nothing", () => {
    const q: Question = { id: "z", cls: "narrow", query: "zzz", expect: ["corpus-a/doc1.md"], note: "" };
    const r = evaluateQuestion(index, q, sources, CORPORA);
    expect(r.pass).toBe(false);
    expect(r.total).toBe(0);
    expect(r.missing).toEqual(["corpus-a/doc1.md"]);
  });

  it("resolves a pure structured filter (reverse-lookup)", () => {
    const q: Question = {
      id: "r",
      cls: "reverse-lookup",
      query: "",
      filters: { capabilities: ["access-control"] },
      expect: ["corpus-a/doc1.md", "corpus-b/doc3.md"],
      note: "",
    };
    const r = evaluateQuestion(index, q, sources, CORPORA);
    expect(r.pass).toBe(true);
    expect(r.missing).toEqual([]);
  });

  it("spanCorpora passes only when the top-K covers >1 corpus", () => {
    const spans: Question = {
      id: "x",
      cls: "cross-domain",
      query: "alpha",
      expect: ["corpus-a/doc1.md"],
      spanCorpora: true,
      note: "",
    };
    const spanResult = evaluateQuestion(index, spans, sources, CORPORA);
    expect(spanResult.corporaCovered).toEqual(["corpus-a", "corpus-b"]);
    expect(spanResult.pass).toBe(true);

    // "booking" hits only doc1 (corpus-a), so the span requirement fails even
    // though the expected doc is present.
    const single: Question = { ...spans, id: "x2", query: "booking" };
    const singleResult = evaluateQuestion(index, single, sources, CORPORA);
    expect(singleResult.matched.length).toBe(1);
    expect(singleResult.corporaCovered).toEqual(["corpus-a"]);
    expect(singleResult.pass).toBe(false);
  });
});

describe("evaluate + renderReport", () => {
  it("tallies pass/fail and renders a markdown report with the verdict", () => {
    const questions: Question[] = [
      { id: "m", cls: "narrow", query: "alpha", expect: ["corpus-a/doc1.md"], note: "hit" },
      { id: "z", cls: "narrow", query: "zzz", expect: ["corpus-a/doc1.md"], note: "miss" },
    ];
    const report = evaluate(index, questions, sources, CORPORA);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(1);

    const imported: ImportResult = {
      imported: [],
      warnings: [],
      stats: [{ corpus: "corpus-a", files: 2 }],
    };
    const md = renderReport(imported, report, "2026-07-02T00:00:00.000Z");
    expect(md).toContain("Retrieval eval");
    expect(md).toContain("⚠️ REVIEW"); // one failure → not a clean GO
    expect(md).toContain("| m |");
    expect(md).toContain("| z |");
  });
});

// `recordPath` sanity: the id→path mapping the index uses (kept for pointer paths).
describe("recordPath", () => {
  it("maps an id to its records/<id>.md path", () => {
    expect(recordPath("01J")).toBe("records/01J.md");
  });
});
