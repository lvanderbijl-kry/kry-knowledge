import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createServer, newIndexState, type IndexState } from "../index.js";
import type { AppConfig } from "../config/app.js";

const config: AppConfig = {
  port: 0,
  commitHash: "test-sha",
  corpus: { repoUrl: "file:///unused", dir: "/tmp/unused" },
  maxBodyBytes: 1024 * 1024,
};

/** Start a server bound to the given index state; returns base URL + closer. */
async function startServer(state: IndexState): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer(config, state);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe("health server — index ready", () => {
  let baseUrl: string;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const state: IndexState = { ready: true, recordCount: 3 };
    ({ baseUrl, close } = await startServer(state));
  });
  afterAll(() => close());

  it("GET /_health returns 200 with status ok, commit and index record count", async () => {
    const res = await fetch(`${baseUrl}/_health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as {
      status: string;
      commit: string;
      index: { ready: boolean; records: number };
    };
    expect(body.status).toBe("ok");
    expect(body.commit).toBe("test-sha");
    expect(body.index.ready).toBe(true);
    expect(body.index.records).toBe(3);
  });

  it("serves the health check through the ALB path prefix", async () => {
    const res = await fetch(`${baseUrl}/api/knowledge-service/_health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("ok");
  });

  it("routes an unknown path to the OIDC-gated web UI (401 unauthenticated)", async () => {
    // Non-API, non-health paths are now owned by the read-only human web UI
    // (docs/PLAN.md §5), which fails closed without an ALB OIDC identity.
    const res = await fetch(`${baseUrl}/does-not-exist`);
    expect(res.status).toBe(401);
  });
});

describe("health server — index not ready", () => {
  it("GET /_health returns 503 while the index is still building", async () => {
    const { baseUrl, close } = await startServer(newIndexState());
    try {
      const res = await fetch(`${baseUrl}/_health`);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { status: string; index: { ready: boolean } };
      expect(body.status).toBe("starting");
      expect(body.index.ready).toBe(false);
    } finally {
      await close();
    }
  });

  it("surfaces the build error on /_health when the boot build failed", async () => {
    const state: IndexState = { ready: false, recordCount: 0, error: "clone failed" };
    const { baseUrl, close } = await startServer(state);
    try {
      const res = await fetch(`${baseUrl}/_health`);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { index: { error?: string } };
      expect(body.index.error).toBe("clone failed");
    } finally {
      await close();
    }
  });
});
