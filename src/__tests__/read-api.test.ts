// Read-API HTTP integration tests: stand up the real node:http server over a
// resident ReadModel and drive both transports end-to-end — the MCP
// streamable-HTTP endpoint at /mcp and the REST mirror under /api/* — including
// bearer-auth rejection, the not-ready (503) window, and staleness surfacing
// (docs/PLAN.md §5/§6; issue #10 acceptance criteria).

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createServer, newIndexState, type IndexState, type ReadModelHolder } from "../index.js";
import { ReadModel } from "../read/ReadModel.js";
import { UsageTelemetry } from "../telemetry/usage.js";
import type { AppConfig } from "../config/app.js";
import { AS_OF, FIXTURE_RECORDS, ID_FRESH_CANONICAL, ID_MULTI, ID_STALE_LIVE } from "./fixtures.js";

const TOKEN = "test-bearer-token";
const config: AppConfig = {
  port: 0,
  commitHash: "test-sha",
  corpus: { repoUrl: "file:///unused", dir: "/tmp/unused" },
  mcpBearerToken: TOKEN,
  maxBodyBytes: 1024 * 1024,
};

interface Server {
  baseUrl: string;
  telemetry: UsageTelemetry;
  close: () => Promise<void>;
}

function start(
  state: IndexState,
  models: ReadModelHolder,
  cfg: AppConfig = config,
  telemetry: UsageTelemetry = new UsageTelemetry(),
): Promise<Server> {
  const server = createServer(cfg, state, models, {}, telemetry);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        telemetry,
        close: () => new Promise((res, rej) => server.close((e) => (e ? rej(e) : res()))),
      });
    });
  });
}

/** POST a JSON-RPC message to /mcp with the given (optional) bearer token. */
function rpc(baseUrl: string, body: unknown, token?: string): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

const authHeader = { Authorization: `Bearer ${TOKEN}` };

// A ready server backed by the fixture corpus, shared across the happy-path tests.
let ready: Server;

beforeAll(async () => {
  const state: IndexState = { ready: true, recordCount: FIXTURE_RECORDS.length };
  const models: ReadModelHolder = { model: ReadModel.build(FIXTURE_RECORDS, { asOf: AS_OF }) };
  ready = await start(state, models);
});

afterAll(async () => {
  await ready.close();
});

describe("/mcp — auth", () => {
  it("rejects a request with no bearer token as 401", async () => {
    const res = await rpc(ready.baseUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(401);
  });

  it("rejects a wrong bearer token as 401", async () => {
    const res = await rpc(ready.baseUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "nope");
    expect(res.status).toBe(401);
  });
});

describe("/mcp — protocol", () => {
  it("lists the five tools for an authed client", async () => {
    const res = await rpc(ready.baseUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" }, TOKEN);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    expect(body.result.tools.map((t) => t.name)).toContain("knowledge_by_capability");
  });

  it("runs knowledge_search and surfaces staleness", async () => {
    const res = await rpc(
      ready.baseUrl,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "knowledge_search", arguments: { query: "access", includeSuperseded: true } } },
      TOKEN,
    );
    const body = (await res.json()) as { result: { content: Array<{ text: string }>; isError: boolean } };
    expect(body.result.isError).toBe(false);
    const payload = JSON.parse(body.result.content[0].text) as { pointers: Array<{ id: string; stale: boolean; altitude: string | null }> };
    const stale = payload.pointers.find((p) => p.id === ID_STALE_LIVE);
    expect(stale?.stale).toBe(true);
    expect(stale?.altitude).toBe("L2");
  });

  it("returns a JSON-RPC parse error (400) for a malformed body", async () => {
    const res = await fetch(`${ready.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeader },
      body: "{ not json",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32700);
  });

  it("rejects an oversized body with 413", async () => {
    // Stand up a server with a tiny body cap so we needn't stream a real MiB.
    const state: IndexState = { ready: true, recordCount: FIXTURE_RECORDS.length };
    const models: ReadModelHolder = { model: ReadModel.build(FIXTURE_RECORDS, { asOf: AS_OF }) };
    const tiny = await start(state, models, { ...config, maxBodyBytes: 16 });
    try {
      const res = await fetch(`${tiny.baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeader },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { padding: "x".repeat(64) } }),
      });
      expect(res.status).toBe(413);
    } finally {
      await tiny.close();
    }
  });

  it("accepts an all-notification body with 202 and no content", async () => {
    const res = await rpc(ready.baseUrl, { jsonrpc: "2.0", method: "notifications/initialized" }, TOKEN);
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("declines GET (no SSE) with 405", async () => {
    const res = await fetch(`${ready.baseUrl}/mcp`, { method: "GET", headers: authHeader });
    expect(res.status).toBe(405);
  });
});

describe("/api — REST mirror", () => {
  it("rejects /api/search without a bearer token as 401", async () => {
    const res = await fetch(`${ready.baseUrl}/api/search?q=access`);
    expect(res.status).toBe(401);
  });

  it("GET /api/search returns freshness-augmented pointers", async () => {
    const res = await fetch(`${ready.baseUrl}/api/search?q=access&includeSuperseded=true`, { headers: authHeader });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pointers: Array<{ id: string; stale: boolean }> };
    expect(body.pointers.some((p) => p.id === ID_STALE_LIVE && p.stale)).toBe(true);
  });

  it("GET /api/search narrows by a repeated/comma filter", async () => {
    const res = await fetch(`${ready.baseUrl}/api/search?q=&repos=kry-billing`, { headers: authHeader });
    const body = (await res.json()) as { pointers: Array<{ repos: string[] }> };
    expect(body.pointers.length).toBeGreaterThan(0);
    expect(body.pointers.every((p) => p.repos.includes("kry-billing"))).toBe(true);
  });

  it("GET /api/get resolves a record by id and 404s an unknown id", async () => {
    const ok = await fetch(`${ready.baseUrl}/api/get?id=${ID_FRESH_CANONICAL}`, { headers: authHeader });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { type: string }).type).toBe("record");

    const missing = await fetch(`${ready.baseUrl}/api/get?id=01J9Z6H8Q0X4K3M2N1P5R7T9ZZ`, { headers: authHeader });
    expect(missing.status).toBe(404);
  });

  it("GET /api/get rejects supplying both id and path with 400", async () => {
    const res = await fetch(`${ready.baseUrl}/api/get?id=${ID_FRESH_CANONICAL}&path=records/x.md`, { headers: authHeader });
    expect(res.status).toBe(400);
  });

  it("GET /api/by-repo returns the L2 card", async () => {
    const res = await fetch(`${ready.baseUrl}/api/by-repo?repo=kry-user`, { headers: authHeader });
    const body = (await res.json()) as { kind: string; page: { altitude: string } | null };
    expect(body.kind).toBe("repo");
    expect(body.page?.altitude).toBe("L2");
  });

  it("GET /api/by-capability returns the L3 trace", async () => {
    const res = await fetch(`${ready.baseUrl}/api/by-capability?slug=booking`, { headers: authHeader });
    const body = (await res.json()) as { pointers: Array<{ id: string }>; page: { altitude: string } | null };
    expect(body.pointers.map((p) => p.id)).toContain(ID_MULTI);
    expect(body.page?.altitude).toBe("L3");
  });

  it("GET /api/by-concept returns records with no compiled page", async () => {
    const res = await fetch(`${ready.baseUrl}/api/by-concept?slug=patient-user-link`, { headers: authHeader });
    const body = (await res.json()) as { kind: string; page: unknown };
    expect(body.kind).toBe("concept");
    expect(body.page).toBeNull();
  });

  it("400s a reverse lookup missing its key", async () => {
    const res = await fetch(`${ready.baseUrl}/api/by-repo`, { headers: authHeader });
    expect(res.status).toBe(400);
  });

  it("serves the read API through the ALB path prefix", async () => {
    const res = await fetch(`${ready.baseUrl}/api/knowledge-service/api/search?q=access`, { headers: authHeader });
    expect(res.status).toBe(200);
  });

  it("records a query→hit telemetry event for a REST read, counting a compiled page as a hit", async () => {
    const before = ready.telemetry.events().length;
    // kry-user has an L2 card, so the compiled page must be counted in `hits`.
    await fetch(`${ready.baseUrl}/api/by-repo?repo=kry-user`, { headers: authHeader });
    const events = ready.telemetry.events();
    expect(events.length).toBe(before + 1);
    const last = events.at(-1)!;
    expect(last).toMatchObject({ surface: "rest", action: "by-repo", query: "kry-user", hit: true });
    expect(last.hits).toBeGreaterThanOrEqual(1);
  });
});

describe("read API — not ready", () => {
  it("answers 503 on /mcp and /api while the model is still building", async () => {
    const server = await start(newIndexState(), {});
    try {
      const mcp = await rpc(server.baseUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" }, TOKEN);
      expect(mcp.status).toBe(503);
      const api = await fetch(`${server.baseUrl}/api/search?q=x`, { headers: authHeader });
      expect(api.status).toBe(503);
    } finally {
      await server.close();
    }
  });
});
