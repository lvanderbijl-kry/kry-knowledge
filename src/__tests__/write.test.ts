// WriteService integration tests (work issue #11 acceptance criteria). Stands up a
// real bare git remote and real GitCorpus clones so the write path is exercised
// end-to-end — append → regenerate → commit → push — against genuine git, not a
// mock. Covers: a valid write lands and is visible to reads; opaque-author
// assignment (and email-author refusal); write-time PII rejection; near-duplicate
// candidates; and a concurrent second write landing with no conflict via
// pull-rebase-retry.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitCorpus } from "../corpus/GitCorpus.js";
import { RecordStore } from "../corpus/RecordStore.js";
import { ReadModel } from "../read/ReadModel.js";
import { Vocabulary } from "../corpus/Vocabulary.js";
import { WriteService, WriteValidationError, type WriteInput } from "../write/WriteService.js";
import { PiiRejectedError } from "../write/pii.js";
import { VocabularyError } from "../corpus/Vocabulary.js";

const AS_OF = "2026-07-03";
const AUTHOR = "agent:test-principal";
const vocabulary = Vocabulary.loadSeed();

/** Run git in `cwd` with a deterministic identity, throwing on failure. */
function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=test@kry.se", "-c", "user.name=Test", ...args], {
    cwd,
    stdio: "pipe",
  });
}

let tmpRoot: string;
let remoteUrl: string;
/** Id of the record seeded into the corpus before each test. */
let seedId: string;

/** A well-formed draft; overridable per test. */
function draft(over: Partial<WriteInput> = {}): WriteInput {
  return {
    title: "Booking cancellation flow",
    summary: "How a booking is cancelled and refunded.",
    body: "The cancellation endpoint releases the slot and issues a refund.\n",
    repos: ["kry-user"],
    concepts: ["patient-user-link"],
    capabilities: ["booking"],
    kind: "synthesis",
    ...over,
  };
}

/** Build a WriteService over a fresh clone of the shared remote. */
async function makeWriter(
  dirName: string,
  opts: { withModel?: boolean } = {},
): Promise<{ writer: WriteService; root: string; models: { model?: ReadModel } }> {
  const corpus = new GitCorpus({ repoUrl: remoteUrl, dir: path.join(tmpRoot, dirName) });
  const root = await corpus.clone();
  const models: { model?: ReadModel } = {};
  if (opts.withModel !== false) {
    models.model = ReadModel.build(new RecordStore(root).list(), { asOf: AS_OF });
  }
  // Fixed clock so created / last_verified / citation.captured are deterministic.
  const now = () => new Date(`${AS_OF}T00:00:00Z`);
  const writer = new WriteService({ corpus, root, vocabulary, asOf: AS_OF, models, now });
  return { writer, root, models };
}

/** Clone the remote afresh and list its records — the source-of-truth after a push. */
function remoteRecords(): ReturnType<RecordStore["list"]> {
  const verifyDir = path.join(tmpRoot, `verify-${Math.abs(hash(remoteUrl + Date.now()))}`);
  execFileSync("git", ["clone", "--quiet", remoteUrl, verifyDir], { stdio: "pipe" });
  return new RecordStore(verifyDir).list();
}

/** Tiny stable hash for unique temp dir names (no Date.now determinism needed). */
function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kry-knowledge-write-"));
  // A bare remote is the push target; seed it with one record via a working clone.
  const bare = path.join(tmpRoot, "remote.git");
  fs.mkdirSync(bare, { recursive: true });
  git(bare, "init", "--bare", "-b", "main");
  remoteUrl = `file://${bare}`;

  const seedDir = path.join(tmpRoot, "seed");
  git(tmpRoot, "clone", "--quiet", remoteUrl, seedDir);
  const seed = new RecordStore(seedDir, { vocabulary }).append(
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
  seedId = seed.frontmatter.id;
  git(seedDir, "add", "-A");
  git(seedDir, "commit", "-m", "seed corpus");
  git(seedDir, "push", "origin", "main");
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("WriteService.write — happy path", () => {
  it("appends, regenerates, pushes, and becomes visible to reads", async () => {
    const { writer, root, models } = await makeWriter("writer-a");

    const result = await writer.write(draft(), { author: AUTHOR });

    // The record file exists locally and the commit sha is returned.
    expect(fs.existsSync(path.join(root, result.path))).toBe(true);
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);

    // It landed on the remote (seed + the new one), and derived artifacts regenerated.
    const remote = remoteRecords();
    expect(remote.map((r) => r.frontmatter.id).sort()).toEqual([seedId, result.id].sort());
    // The resident model was refreshed, so a read sees the new record immediately.
    expect(models.model!.get(result.id)?.type).toBe("record");
    expect(models.model!.search("cancellation").total).toBeGreaterThan(0);
  });

  it("snapshots citations, stamping captured with today when omitted", async () => {
    const { writer } = await makeWriter("writer-a");
    const result = await writer.write(
      draft({
        citations: [
          { ref: "kry-user/src/Booking.ts:42", snapshot_sha: "abc123" },
          { ref: "kry-user/src/Refund.ts:7", snapshot_sha: "def456", captured: "2026-01-01" },
        ],
      }),
      { author: AUTHOR },
    );
    expect(result.frontmatter.citations).toEqual([
      { ref: "kry-user/src/Booking.ts:42", snapshot_sha: "abc123", captured: AS_OF },
      { ref: "kry-user/src/Refund.ts:7", snapshot_sha: "def456", captured: "2026-01-01" },
    ]);
  });

  it("regenerates the manifest to include the new record", async () => {
    const { writer, root } = await makeWriter("writer-a");
    const result = await writer.write(draft(), { author: AUTHOR });
    const manifest = fs.readFileSync(path.join(root, "manifest.md"), "utf8");
    expect(manifest).toContain(result.id);
    expect(manifest).toContain(seedId);
  });
});

describe("WriteService.write — opaque author", () => {
  it("attributes the record to the authenticated principal, never the caller body", async () => {
    const { writer } = await makeWriter("writer-a");
    const result = await writer.write(draft(), { author: AUTHOR });
    expect(result.frontmatter.author).toBe(AUTHOR);
    // A caller cannot set author: WriteInput has no author field. Even a smuggled
    // one (via `as any`) is ignored — the service uses ctx.author.
    const sneaky = await writer.write(
      { ...draft(), author: "attacker@evil.com" } as unknown as WriteInput,
      { author: AUTHOR },
    );
    expect(sneaky.frontmatter.author).toBe(AUTHOR);
  });

  it("refuses an email-shaped principal", async () => {
    const { writer } = await makeWriter("writer-a");
    await expect(writer.write(draft(), { author: "someone@kry.se" })).rejects.toBeInstanceOf(
      WriteValidationError,
    );
  });
});

describe("WriteService.write — PII rejection", () => {
  it("rejects a body containing an email and writes nothing", async () => {
    const { writer } = await makeWriter("writer-a");
    const before = remoteRecords().length;
    await expect(
      writer.write(draft({ body: "questions? mail me at dev@kry.se\n" }), { author: AUTHOR }),
    ).rejects.toBeInstanceOf(PiiRejectedError);
    // Nothing pushed: the remote is unchanged.
    expect(remoteRecords().length).toBe(before);
  });

  it("rejects a phone number in the summary", async () => {
    const { writer } = await makeWriter("writer-a");
    await expect(
      writer.write(draft({ summary: "on call +46 70 123 45 67" }), { author: AUTHOR }),
    ).rejects.toBeInstanceOf(PiiRejectedError);
  });
});

describe("WriteService.write — validation", () => {
  it("rejects an unknown concept slug against the vocabulary", async () => {
    const { writer } = await makeWriter("writer-a");
    await expect(
      writer.write(draft({ concepts: ["not-a-real-concept"] }), { author: AUTHOR }),
    ).rejects.toBeInstanceOf(VocabularyError);
  });
});

describe("WriteService.write — dedup candidates", () => {
  it("returns the resembling live record as a supersede/merge candidate", async () => {
    const { writer } = await makeWriter("writer-a");
    const result = await writer.write(
      draft({
        title: "Patient user link",
        summary: "The patient user link relationship.",
        concepts: ["patient-user-link"],
        capabilities: ["access-control"],
      }),
      { author: AUTHOR },
    );
    expect(result.candidates.map((c) => c.id)).toContain(seedId);
    expect(result.candidates[0].reason).toMatch(/shares/);
  });

  it("returns no candidates for an unrelated record", async () => {
    const { writer } = await makeWriter("writer-a");
    const result = await writer.write(
      draft({
        title: "SMS delivery retries",
        summary: "How outbound SMS retries on transient failure.",
        repos: ["kry-messaging"],
        concepts: ["care-recipient"],
        capabilities: ["sms"],
      }),
      { author: AUTHOR },
    );
    expect(result.candidates).toEqual([]);
  });

  it("surfaces a candidate whose overlap is only in the body (issue #54: WriteService threads input.body into findCandidates)", async () => {
    const { writer } = await makeWriter("writer-a");

    // Title/summary carry no shared vocabulary with the draft below — only the
    // body does ("parcel scanned at the depot").
    const existing = await writer.write(
      draft({
        title: "Refund timing edge cases",
        summary: "Edge cases around when a refund is issued.",
        body: "The courier confirms the parcel was scanned at the depot before the refund is issued.\n",
        repos: ["kry-billing"],
        concepts: ["care-facilities"],
        capabilities: ["payments"],
      }),
      { author: AUTHOR },
    );

    // Title/summary here are just the body-only vocabulary shared with `existing`
    // ("parcel scanned at depot") — retrieval only sees title+summary, so this is
    // what makes the candidate discoverable at all. Its body then shares
    // substantially more with `existing`'s body. Were WriteService not passing
    // `input.body` through, the re-rank would score title+summary only and this
    // pair would come back with `similarity: 0`.
    const result = await writer.write(
      draft({
        title: "Parcel scanned at depot",
        summary: "Parcel scanned at depot",
        body: "Confirmation that the parcel was scanned at the depot happens before any refund is issued.\n",
        repos: ["kry-billing"],
        concepts: ["care-facilities"],
        capabilities: ["payments"],
      }),
      { author: AUTHOR },
    );

    const candidate = result.candidates.find((c) => c.id === existing.id);
    expect(candidate).toBeDefined();
    expect(candidate!.similarity).toBeGreaterThan(0);
  });
});

describe("WriteService.write — concurrent writers (pull-rebase-retry)", () => {
  it("lands a second write on top of a racing first, with no conflict", async () => {
    const a = await makeWriter("writer-a", { withModel: false });
    const b = await makeWriter("writer-b", { withModel: false });

    // B writes and pushes first — now A's clone is behind the remote tip.
    const resB = await b.writer.write(
      draft({ title: "B record", repos: ["kry-billing"], concepts: ["care-facilities"], capabilities: ["payments"] }),
      { author: "agent:b" },
    );
    // A's write must detect the race, rebase onto B's tip, and still land.
    const resA = await a.writer.write(
      draft({ title: "A record", capabilities: ["booking"] }),
      { author: "agent:a" },
    );

    const ids = remoteRecords().map((r) => r.frontmatter.id).sort();
    expect(ids).toEqual([seedId, resA.id, resB.id].sort());
  });
});
