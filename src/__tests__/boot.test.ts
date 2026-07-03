// Boot integration test (docs/PLAN.md Phase 2 acceptance): stand up a local temp
// git repo as the corpus, then exercise the real boot path — clone it with
// GitCorpus and build the resident ReadModel — and assert it reflects the
// expected record count. Uses a `file://` remote so the clone is a genuine git
// clone (no auth, no network).

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootReadModel, newIndexState } from "../index.js";
import { GitCorpus } from "../corpus/GitCorpus.js";
import { RecordStore } from "../corpus/RecordStore.js";
import type { CorpusConfig } from "../config/app.js";

const RECORD_COUNT = 3;
const AS_OF = "2026-07-03";

let tmpRoot: string;
let remoteDir: string;
let remoteUrl: string;

/** Run git in `cwd` with deterministic identity, throwing on failure. */
function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=test@kry.se", "-c", "user.name=Test", ...args], {
    cwd,
    stdio: "pipe",
  });
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kry-knowledge-boot-"));
  remoteDir = path.join(tmpRoot, "corpus-remote");
  fs.mkdirSync(remoteDir, { recursive: true });
  git(remoteDir, "init", "-b", "main");

  // Seed the corpus with valid records via the real store (assigns ULIDs, validates).
  const store = new RecordStore(remoteDir);
  for (let i = 0; i < RECORD_COUNT; i++) {
    store.append(
      {
        title: `Record ${i}`,
        summary: `Summary for record ${i}`,
        kind: "synthesis",
        trust: "proposed",
        repos: ["kry-user"],
        concepts: ["patient-user-link"],
        capabilities: ["access-control"],
        author: "agent:test",
      },
      `Body of record ${i}.`,
    );
  }

  git(remoteDir, "add", "-A");
  git(remoteDir, "commit", "-m", "seed corpus");
  remoteUrl = `file://${remoteDir}`;
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("bootReadModel", () => {
  it("clones the corpus and builds a read model with the expected record count", async () => {
    const corpus: CorpusConfig = { repoUrl: remoteUrl, dir: path.join(tmpRoot, "checkout-1") };
    const state = newIndexState();

    const model = await bootReadModel(corpus, state, { asOf: AS_OF });
    try {
      expect(state.ready).toBe(true);
      expect(state.recordCount).toBe(RECORD_COUNT);

      // The model is queryable and covers every seeded record.
      const result = model.search("");
      expect(result.total).toBe(RECORD_COUNT);
    } finally {
      model.close();
    }
  });

  it("clones the working copy to the configured local path", async () => {
    const dir = path.join(tmpRoot, "checkout-2");
    const corpus = new GitCorpus({ repoUrl: remoteUrl, dir });
    const localPath = await corpus.clone();

    expect(localPath).toBe(dir);
    expect(fs.existsSync(path.join(dir, ".git"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "records"))).toBe(true);
  });

  it("refreshes an existing checkout instead of failing (warm boot / retry)", async () => {
    const dir = path.join(tmpRoot, "checkout-3");
    const corpus: CorpusConfig = { repoUrl: remoteUrl, dir };

    const first = newIndexState();
    (await bootReadModel(corpus, first, { asOf: AS_OF })).close();
    expect(first.recordCount).toBe(RECORD_COUNT);

    // Second boot over the same dir must pull-refresh rather than clone-fail.
    const second = newIndexState();
    const model = await bootReadModel(corpus, second, { asOf: AS_OF });
    try {
      expect(second.ready).toBe(true);
      expect(second.recordCount).toBe(RECORD_COUNT);
    } finally {
      model.close();
    }
  });
});
