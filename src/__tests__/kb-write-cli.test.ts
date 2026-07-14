// `kb write` / `kb recompile` CLI tests (work issue #64): the local, batchable
// write path the curate-knowledge skill drives against a corpus clone, with no
// running service and no per-record git push.
//
// Covers: append-then-read round-trip on a fixture clone; PII / unknown-vocab /
// email-author rejection with a nonzero exit and nothing written; dedup
// candidates surfaced (and skippable via --no-candidates); `--from` file +
// flag-override merging; batching (no commit unless --commit); determinism of
// `kb recompile`; and multiple `kb write` calls + one `kb recompile` producing
// the same derived/compiled tiers as compiling the same record set directly.

import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  runKb,
  parseWriteArgs,
  parseRecompileArgs,
  type KbIO,
} from "../cli/kb.js";
import { RecordStore } from "../corpus/RecordStore.js";
import { generateArtifacts } from "../corpus/generators.js";
import { curate } from "../corpus/curator.js";
import { CORPUS_LAYOUT } from "../corpus/layout.js";

const AS_OF = "2026-07-14";
const AUTHOR = "agent:curate-knowledge";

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

const tmpDirs: string[] = [];
function freshCorpus(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-write-cli-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function listRecords(corpus: string): ReturnType<RecordStore["list"]> {
  return new RecordStore(corpus).list();
}

describe("parseWriteArgs", () => {
  it("requires --author (or $KB_AUTHOR)", () => {
    expect(() => parseWriteArgs(["write", "--corpus", "/tmp/x"])).toThrow(/--author/);
  });

  it("merges --from with flag overrides, flags winning", () => {
    const dir = freshCorpus();
    const from = path.join(dir, "draft.json");
    fs.writeFileSync(
      from,
      JSON.stringify({
        title: "From file",
        summary: "Summary from file",
        body: "Body from file.\n",
        repos: ["kry-user"],
        concepts: ["patient-user-link"],
        capabilities: ["access-control"],
        kind: "synthesis",
      }),
    );
    const parsed = parseWriteArgs([
      "write",
      "--author",
      AUTHOR,
      "--from",
      from,
      "--title",
      "Overridden title",
    ]);
    expect(parsed.draftRaw["title"]).toBe("Overridden title");
    expect(parsed.draftRaw["summary"]).toBe("Summary from file");
    expect(parsed.author).toBe(AUTHOR);
  });

  it("rejects passing both --body and --body-file", () => {
    const dir = freshCorpus();
    const bodyFile = path.join(dir, "body.txt");
    fs.writeFileSync(bodyFile, "hello\n");
    expect(() =>
      parseWriteArgs([
        "write",
        "--author",
        AUTHOR,
        "--body",
        "inline",
        "--body-file",
        bodyFile,
      ]),
    ).toThrow(/either --body or --body-file/);
  });

  it("rejects a malformed --as-of", () => {
    expect(() =>
      parseWriteArgs(["write", "--author", AUTHOR, "--as-of", "not-a-date"]),
    ).toThrow(/ISO date/);
  });

  it("rejects an unknown flag", () => {
    expect(() => parseWriteArgs(["write", "--author", AUTHOR, "--nonsense"])).toThrow(
      /unknown flag/,
    );
  });
});

describe("parseRecompileArgs", () => {
  it("defaults corpus to $KB_CORPUS/./corpus and as-of to today", () => {
    const parsed = parseRecompileArgs(["recompile"]);
    expect(parsed.corpus).toBeTruthy();
    expect(parsed.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("rejects a malformed --as-of", () => {
    expect(() => parseRecompileArgs(["recompile", "--as-of", "07/14/2026"])).toThrow(
      /ISO date/,
    );
  });
});

describe("kb write — happy path", () => {
  it("appends a schema-valid records/<ulid>.md with server-owned fields stamped", () => {
    const corpus = freshCorpus();
    const { code, out } = capture([
      "write",
      "--corpus",
      corpus,
      "--author",
      AUTHOR,
      "--title",
      "Booking cancellation flow",
      "--summary",
      "How a booking is cancelled and refunded.",
      "--body",
      "The cancellation endpoint releases the slot and issues a refund.\n",
      "--repo",
      "kry-user",
      "--concept",
      "patient-user-link",
      "--capability",
      "access-control",
      "--kind",
      "synthesis",
      "--json",
    ]);
    expect(code).toBe(0);
    const result = JSON.parse(out);
    expect(result.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(result.path).toBe(`records/${result.id}.md`);

    const records = listRecords(corpus);
    expect(records).toHaveLength(1);
    const fm = records[0].frontmatter;
    expect(fm.id).toBe(result.id);
    expect(fm.trust).toBe("proposed");
    expect(fm.author).toBe(AUTHOR);
    expect(fm.created).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(fm.last_verified).toBe(fm.created);
  });

  it("accepts a full draft via --from", () => {
    const corpus = freshCorpus();
    const from = path.join(corpus, "draft.json");
    fs.writeFileSync(
      from,
      JSON.stringify({
        title: "Record access authorization",
        summary: "Who may read a patient's records.",
        body: "IDOR checks enforce ownership.\n",
        repos: ["kry-user"],
        concepts: ["patient-user-link"],
        capabilities: ["access-control"],
        kind: "evidence",
      }),
    );
    const { code } = capture(["write", "--corpus", corpus, "--author", AUTHOR, "--from", from]);
    expect(code).toBe(0);
    expect(listRecords(corpus)).toHaveLength(1);
  });
});

describe("kb write — rejects the same inputs the service rejects", () => {
  function baseArgs(corpus: string, over: string[] = []): string[] {
    return [
      "write",
      "--corpus",
      corpus,
      "--author",
      AUTHOR,
      "--title",
      "Title",
      "--summary",
      "Summary",
      "--body",
      "Body text.\n",
      "--repo",
      "kry-user",
      "--concept",
      "patient-user-link",
      "--capability",
      "access-control",
      "--kind",
      "synthesis",
      ...over,
    ];
  }

  it("rejects a PII-bearing body with a nonzero exit and writes nothing", () => {
    const corpus = freshCorpus();
    const { code, err } = capture(
      baseArgs(corpus, ["--body", "questions? mail me at dev@kry.se\n"]),
    );
    expect(code).not.toBe(0);
    expect(err).toMatch(/PII/);
    expect(listRecords(corpus)).toHaveLength(0);
  });

  it("rejects an unknown concept slug with a nonzero exit and writes nothing", () => {
    const corpus = freshCorpus();
    const { code, err } = capture(baseArgs(corpus, ["--concept", "not-a-real-concept"]));
    expect(code).not.toBe(0);
    expect(err).toMatch(/unknown concept/);
    expect(listRecords(corpus)).toHaveLength(0);
  });

  it("rejects an email-shaped author with a nonzero exit and writes nothing", () => {
    const corpus = freshCorpus();
    const { code, err } = capture([
      "write",
      "--corpus",
      corpus,
      "--author",
      "someone@kry.se",
      "--title",
      "Title",
      "--summary",
      "Summary",
      "--body",
      "Body.\n",
      "--kind",
      "synthesis",
    ]);
    expect(code).not.toBe(0);
    expect(err).toMatch(/opaque id/);
    expect(listRecords(corpus)).toHaveLength(0);
  });

  it("rejects a missing 'kind' with a nonzero exit", () => {
    const corpus = freshCorpus();
    const { code, err } = capture([
      "write",
      "--corpus",
      corpus,
      "--author",
      AUTHOR,
      "--title",
      "Title",
      "--summary",
      "Summary",
      "--body",
      "Body.\n",
    ]);
    expect(code).not.toBe(0);
    expect(err).toMatch(/kind/);
    expect(listRecords(corpus)).toHaveLength(0);
  });
});

describe("kb write — dedup candidates", () => {
  function seedSimilarRecord(corpus: string): string {
    const store = new RecordStore(corpus);
    const seed = store.append(
      {
        title: "Patient user link modelling",
        summary: "The m:n relationship between patients and users.",
        kind: "synthesis",
        trust: "canonical",
        repos: ["kry-user"],
        concepts: ["patient-user-link"],
        capabilities: ["access-control"],
        author: "agent:seed",
      },
      "The patient-user link is modelled as a join table.\n",
    );
    return seed.frontmatter.id;
  }

  it("surfaces a resembling live record as a candidate by default", () => {
    const corpus = freshCorpus();
    const seedId = seedSimilarRecord(corpus);
    const { code, out } = capture([
      "write",
      "--corpus",
      corpus,
      "--author",
      AUTHOR,
      "--title",
      "Patient user link",
      "--summary",
      "The patient user link relationship.",
      "--body",
      "Explains the patient-user link join table.\n",
      "--repo",
      "kry-user",
      "--concept",
      "patient-user-link",
      "--capability",
      "access-control",
      "--kind",
      "synthesis",
      "--json",
    ]);
    expect(code).toBe(0);
    const result = JSON.parse(out);
    expect(result.candidates.map((c: { id: string }) => c.id)).toContain(seedId);
  });

  it("--no-candidates skips the search even when a near-duplicate exists", () => {
    const corpus = freshCorpus();
    seedSimilarRecord(corpus);
    const { code, out } = capture([
      "write",
      "--corpus",
      corpus,
      "--author",
      AUTHOR,
      "--title",
      "Patient user link",
      "--summary",
      "The patient user link relationship.",
      "--body",
      "Explains the patient-user link join table.\n",
      "--repo",
      "kry-user",
      "--concept",
      "patient-user-link",
      "--capability",
      "access-control",
      "--kind",
      "synthesis",
      "--no-candidates",
      "--json",
    ]);
    expect(code).toBe(0);
    expect(JSON.parse(out).candidates).toEqual([]);
  });
});

describe("kb write — batchable: no commit/push unless --commit", () => {
  function initGitCorpus(): string {
    const corpus = freshCorpus();
    execFileSync("git", ["init", "--quiet", "-b", "main"], { cwd: corpus });
    execFileSync("git", ["-c", "user.email=t@t.com", "-c", "user.name=T", "commit", "--allow-empty", "-m", "init"], {
      cwd: corpus,
    });
    return corpus;
  }

  function writeArgs(corpus: string, title: string, extra: string[] = []): string[] {
    return [
      "write",
      "--corpus",
      corpus,
      "--author",
      AUTHOR,
      "--title",
      title,
      "--summary",
      "Summary",
      "--body",
      "Body text.\n",
      "--repo",
      "kry-user",
      "--concept",
      "patient-user-link",
      "--capability",
      "access-control",
      "--kind",
      "synthesis",
      ...extra,
    ];
  }

  it("leaves the working tree dirty (uncommitted) by default", () => {
    const corpus = initGitCorpus();
    expect(capture(writeArgs(corpus, "Record A")).code).toBe(0);
    expect(capture(writeArgs(corpus, "Record B")).code).toBe(0);
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: corpus }).toString();
    expect(status.trim().length).toBeGreaterThan(0);
    expect(listRecords(corpus)).toHaveLength(2);
  });

  it("--commit commits the write locally without pushing anywhere", () => {
    const corpus = initGitCorpus();
    const before = execFileSync("git", ["rev-parse", "HEAD"], { cwd: corpus }).toString().trim();
    expect(capture(writeArgs(corpus, "Record A", ["--commit"])).code).toBe(0);
    const after = execFileSync("git", ["rev-parse", "HEAD"], { cwd: corpus }).toString().trim();
    expect(after).not.toBe(before);
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: corpus }).toString();
    expect(status.trim()).toBe("");
    // No remote configured at all — there is nothing to push to.
    const remotes = execFileSync("git", ["remote"], { cwd: corpus }).toString().trim();
    expect(remotes).toBe("");
  });
});

describe("kb recompile", () => {
  function seedTwoRecords(corpus: string): void {
    const store = new RecordStore(corpus);
    store.append(
      {
        title: "Booking a video meeting",
        summary: "How a patient books a video appointment.",
        kind: "synthesis",
        trust: "canonical",
        repos: ["kry-meeting"],
        concepts: ["patient-user-link"],
        capabilities: ["booking"],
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
        concepts: ["patient-user-link"],
        capabilities: ["access-control"],
        author: "agent:test",
      },
      "IDOR checks enforce ownership.\n",
    );
  }

  it("regenerates the manifest + compiled tier from the records on disk", () => {
    const corpus = freshCorpus();
    seedTwoRecords(corpus);
    const { code } = capture(["recompile", "--corpus", corpus, "--as-of", AS_OF]);
    expect(code).toBe(0);

    const manifest = fs.readFileSync(path.join(corpus, CORPUS_LAYOUT.manifest), "utf8");
    expect(manifest).toContain("Booking a video meeting");
    expect(manifest).toContain("Record access authorization");

    expect(fs.existsSync(path.join(corpus, CORPUS_LAYOUT.compiledIndex))).toBe(true);
    expect(fs.existsSync(path.join(corpus, CORPUS_LAYOUT.compiledL2, "kry-meeting.md"))).toBe(true);
  });

  it("is deterministic / byte-reproducible: re-running is a no-op diff", () => {
    const corpus = freshCorpus();
    seedTwoRecords(corpus);
    expect(capture(["recompile", "--corpus", corpus, "--as-of", AS_OF]).code).toBe(0);
    const manifestFirst = fs.readFileSync(path.join(corpus, CORPUS_LAYOUT.manifest), "utf8");
    const indexFirst = fs.readFileSync(path.join(corpus, CORPUS_LAYOUT.compiledIndex), "utf8");

    expect(capture(["recompile", "--corpus", corpus, "--as-of", AS_OF]).code).toBe(0);
    const manifestSecond = fs.readFileSync(path.join(corpus, CORPUS_LAYOUT.manifest), "utf8");
    const indexSecond = fs.readFileSync(path.join(corpus, CORPUS_LAYOUT.compiledIndex), "utf8");

    expect(manifestSecond).toBe(manifestFirst);
    expect(indexSecond).toBe(indexFirst);
  });

  it("batch: multiple 'kb write' calls + one 'kb recompile' matches compiling the same record set directly", () => {
    const corpus = freshCorpus();
    const writeOne = (title: string, repo: string, concept: string, capability: string) =>
      capture([
        "write",
        "--corpus",
        corpus,
        "--author",
        AUTHOR,
        "--title",
        title,
        "--summary",
        `Summary for ${title}`,
        "--body",
        "Body text.\n",
        "--repo",
        repo,
        "--concept",
        concept,
        "--capability",
        capability,
        "--kind",
        "synthesis",
        "--no-candidates",
      ]);

    expect(writeOne("Record A", "kry-user", "patient-user-link", "access-control").code).toBe(0);
    expect(writeOne("Record B", "kry-meeting", "patient-user-link", "booking").code).toBe(0);
    expect(writeOne("Record C", "kry-user", "patient-user-link", "access-control").code).toBe(0);

    // No recompile happened yet: no derived/compiled tier on disk.
    expect(fs.existsSync(path.join(corpus, CORPUS_LAYOUT.manifest))).toBe(false);

    expect(capture(["recompile", "--corpus", corpus, "--as-of", AS_OF]).code).toBe(0);

    const viaCli = {
      manifest: fs.readFileSync(path.join(corpus, CORPUS_LAYOUT.manifest), "utf8"),
      index: fs.readFileSync(path.join(corpus, CORPUS_LAYOUT.compiledIndex), "utf8"),
    };

    // Same result as directly compiling the final record set once (what the
    // service's per-write recompile would converge to after all three writes).
    const records = listRecords(corpus);
    expect(records).toHaveLength(3);
    const expectedArtifacts = generateArtifacts(records);
    const expectedCompiled = curate(records, { asOf: AS_OF });
    const expectedManifest = expectedArtifacts.find((f) => f.path === CORPUS_LAYOUT.manifest)!.content;
    const expectedIndex = expectedCompiled.find((f) => f.path === CORPUS_LAYOUT.compiledIndex)!.content;

    expect(viaCli.manifest).toBe(expectedManifest);
    expect(viaCli.index).toBe(expectedIndex);
  });
});
