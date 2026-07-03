// Write-API HTTP integration tests (work issue #11): drive the write path through
// the real node:http server over both transports — REST `POST /api/write` and the
// MCP `knowledge_write` tool at `/mcp` — backed by a real git corpus. Covers bearer
// auth, the opaque server-assigned author, PII rejection (400), and that the write
// tool is advertised only when the corpus is writable.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import {
  createServer,
  type IndexState,
  type ReadModelHolder,
  type WriteServiceHolder,
} from "../index.js";
import { GitCorpus } from "../corpus/GitCorpus.js";
import { RecordStore } from "../corpus/RecordStore.js";
import { ReadModel } from "../read/ReadModel.js";
import { Vocabulary } from "../corpus/Vocabulary.js";
import { WriteService } from "../write/WriteService.js";
import type { AppConfig } from "../config/app.js";

const AS_OF = "2026-07-03";
const TOKEN = "test-bearer-token";
const config: AppConfig = {
  port: 0,
  commitHash: "test-sha",
  corpus: { repoUrl: "file:///unused", dir: "/tmp/unused" },
  mcpBearerToken: TOKEN,
  maxBodyBytes: 1024 * 1024,
};
const authHeader = { Authorization: `Bearer ${TOKEN}` } as const;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=test@kry.se", "-c", "user.name=Test", ...args], {
    cwd,
    stdio: "pipe",
  });
}

let tmpRoot: string;
let baseUrl: string;
let close: () => Promise<void>;

const validDraft = {
  title: "Booking cancellation flow",
  summary: "How a booking is cancelled and refunded.",
  body: "The cancellation endpoint releases the slot and issues a refund.\n",
  repos: ["kry-user"],
  concepts: ["patient-user-link"],
  capabilities: ["booking"],
  kind: "synthesis",
};

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kry-knowledge-write-api-"));
  const bare = path.join(tmpRoot, "remote.git");
  fs.mkdirSync(bare, { recursive: true });
  git(bare, "init", "--bare", "-b", "main");
  const remoteUrl = `file://${bare}`;

  // Seed the remote with an empty initial commit so `main` exists to clone/push to.
  const seedDir = path.join(tmpRoot, "seed");
  git(tmpRoot, "clone", "--quiet", remoteUrl, seedDir);
  fs.writeFileSync(path.join(seedDir, "README.md"), "# corpus\n");
  git(seedDir, "add", "-A");
  git(seedDir, "commit", "-m", "seed");
  git(seedDir, "push", "origin", "main");

  const corpus = new GitCorpus({ repoUrl: remoteUrl, dir: path.join(tmpRoot, "checkout") });
  const root = await corpus.clone();
  const state: IndexState = { ready: true, recordCount: 0 };
  const models: ReadModelHolder = {
    model: ReadModel.build(new RecordStore(root).list(), { asOf: AS_OF }),
  };
  const writers: WriteServiceHolder = {
    writer: new WriteService({
      corpus,
      root,
      vocabulary: Vocabulary.loadSeed(),
      asOf: AS_OF,
      models,
      indexState: state,
    }),
  };

  const server = createServer(config, state, models, writers);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
  close = () => new Promise((res, rej) => server.close((e) => (e ? rej(e) : res())));
});

afterAll(async () => {
  await close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("POST /api/write", () => {
  it("rejects a write with no bearer token as 401", async () => {
    const res = await fetch(`${baseUrl}/api/write`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validDraft),
    });
    expect(res.status).toBe(401);
  });

  it("appends a record, assigns an opaque author, and makes it readable", async () => {
    const res = await fetch(`${baseUrl}/api/write`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader },
      body: JSON.stringify(validDraft),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      id: string;
      trust: string;
      author: string;
      commit: string;
    };
    // Server-owned attribution: opaque principal, never an email; new writes are proposed.
    expect(body.author).toMatch(/^agent:[0-9a-f]{16}$/);
    expect(body.author).not.toContain("@");
    expect(body.trust).toBe("proposed");
    expect(body.commit).toMatch(/^[0-9a-f]{40}$/);

    // The freshly written record is immediately readable through the read API.
    const get = await fetch(`${baseUrl}/api/get?id=${body.id}`, { headers: authHeader });
    expect(get.status).toBe(200);
    expect(((await get.json()) as { type: string }).type).toBe("record");
  });

  it("rejects a body containing PII with 400", async () => {
    const res = await fetch(`${baseUrl}/api/write`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader },
      body: JSON.stringify({ ...validDraft, body: "mail me at dev@kry.se\n" }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("PII");
  });

  it("rejects a malformed draft (missing body) with 400", async () => {
    const { body: _omit, ...noBody } = validDraft;
    const res = await fetch(`${baseUrl}/api/write`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader },
      body: JSON.stringify(noBody),
    });
    expect(res.status).toBe(400);
  });
});

describe("MCP knowledge_write", () => {
  function rpc(body: unknown): Promise<Response> {
    return fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader },
      body: JSON.stringify(body),
    });
  }

  it("advertises knowledge_write in tools/list when the corpus is writable", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const body = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    expect(body.result.tools.map((t) => t.name)).toContain("knowledge_write");
  });

  it("appends a record via tools/call and returns its id", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "knowledge_write",
        arguments: {
          ...validDraft,
          title: "Search ranking overview",
          concepts: ["patient-user-link"],
          capabilities: ["search"],
        },
      },
    });
    const body = (await res.json()) as { result: { content: Array<{ text: string }>; isError: boolean } };
    expect(body.result.isError).toBe(false);
    const payload = JSON.parse(body.result.content[0].text) as { id: string; author: string };
    expect(payload.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(payload.author).toMatch(/^agent:[0-9a-f]{16}$/);
  });

  it("keeps reads working when a batch mixes a write with a following read", async () => {
    // The write rebuilds and closes the resident model mid-batch; a read after it in
    // the same batch must still resolve the fresh model, not the closed one.
    const res = await rpc([
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "knowledge_write",
          arguments: {
            ...validDraft,
            title: "Batched write then read",
            concepts: ["patient-user-link"],
            capabilities: ["search"],
          },
        },
      },
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "knowledge_search", arguments: { query: "booking" } } },
    ]);
    const body = (await res.json()) as Array<{ id: number; result?: { isError?: boolean }; error?: unknown }>;
    const write = body.find((r) => r.id === 10);
    const read = body.find((r) => r.id === 11);
    expect(write?.result?.isError).toBe(false);
    // The read succeeded against the rebuilt model — no protocol error, no closed-db throw.
    expect(read?.error).toBeUndefined();
    expect(read?.result?.isError).toBe(false);
  });

  it("reports a PII write as an MCP tool error result", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "knowledge_write",
        arguments: { ...validDraft, title: "Contact", body: "call +46 70 123 45 67\n" },
      },
    });
    const body = (await res.json()) as { result: { content: Array<{ text: string }>; isError: boolean } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("PII");
  });
});
