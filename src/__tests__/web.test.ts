// Web-UI HTTP integration tests: stand up the real node:http server over a
// resident ReadModel and drive the read-only human UI end-to-end — OIDC
// fail-closed, browse/search/reverse/detail routes, staleness + trust surfacing,
// and the query→hit telemetry the reads emit (docs/PLAN.md §5/§6; issue #14).

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createServer, type IndexState, type ReadModelHolder } from "../index.js";
import { ReadModel } from "../read/ReadModel.js";
import { UsageTelemetry } from "../telemetry/usage.js";
import type { AppConfig } from "../config/app.js";
import { AS_OF, FIXTURE_RECORDS, ID_FRESH_CANONICAL, ID_STALE_LIVE } from "./fixtures.js";

const config: AppConfig = {
  port: 0,
  commitHash: "test-sha",
  corpus: { repoUrl: "file:///unused", dir: "/tmp/unused" },
  mcpBearerToken: "test-bearer-token",
  maxBodyBytes: 1024 * 1024,
};

/** An ALB-style OIDC data JWT for the given email. */
function oidcData(email: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "ES256" })}.${b64({ email, sub: "u-1" })}.${b64("sig")}`;
}
const OIDC = oidcData("dev@kry.se");

interface Server {
  baseUrl: string;
  telemetry: UsageTelemetry;
  close: () => Promise<void>;
}

function start(state: IndexState, models: ReadModelHolder): Promise<Server> {
  const telemetry = new UsageTelemetry();
  const server = createServer(config, state, models, {}, telemetry);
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

/** GET a UI path with the OIDC header (unless `anon`). */
function ui(baseUrl: string, path: string, opts: { anon?: boolean; method?: string } = {}): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: opts.method ?? "GET",
    headers: opts.anon ? {} : { "x-amzn-oidc-data": OIDC },
  });
}

let srv: Server;

beforeAll(async () => {
  const state: IndexState = { ready: true, recordCount: FIXTURE_RECORDS.length };
  const models: ReadModelHolder = { model: ReadModel.build(FIXTURE_RECORDS, { asOf: AS_OF }) };
  srv = await start(state, models);
});

afterAll(async () => {
  await srv.close();
});

describe("web UI — auth", () => {
  it("refuses the root without an OIDC identity (401)", async () => {
    const res = await ui(srv.baseUrl, "/", { anon: true });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("OIDC");
  });

  it("serves the browse index to an authenticated user (200)", async () => {
    const res = await ui(srv.baseUrl, "/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("kry-user"); // a repo facet, linkable
    expect(html).toContain("dev@kry.se"); // the signed-in identity
  });

  it("rejects a non-GET method (read-only UI) with 405", async () => {
    const res = await ui(srv.baseUrl, "/", { method: "POST" });
    expect(res.status).toBe(405);
  });
});

describe("web UI — search", () => {
  it("renders results and visibly marks a stale record + its trust", async () => {
    const res = await ui(srv.baseUrl, "/search?q=access");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Legacy access note"); // the stale live record
    expect(html).toContain("stale"); // staleness surfaced
    expect(html).toContain("canonical"); // trust surfaced (fresh canonical record)
  });

  it("records a query→hit telemetry event for the search", async () => {
    const before = srv.telemetry.events().length;
    await ui(srv.baseUrl, "/search?q=access");
    const events = srv.telemetry.events();
    expect(events.length).toBe(before + 1);
    const last = events[events.length - 1];
    expect(last).toMatchObject({ surface: "web", action: "search", actor: "dev@kry.se", query: "access", hit: true });
    expect(last.recordIds).toContain(ID_STALE_LIVE);
  });

  it("records a miss for a query that matches nothing", async () => {
    await ui(srv.baseUrl, "/search?q=zzzznotacorpusword");
    const last = srv.telemetry.events().at(-1)!;
    expect(last).toMatchObject({ action: "search", hit: false, hits: 0 });
  });
});

describe("web UI — detail", () => {
  it("renders a record by id with its body and freshness", async () => {
    const res = await ui(srv.baseUrl, `/record?id=${ID_FRESH_CANONICAL}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Access control in kry-user");
    expect(html).toContain("fresh until"); // freshness surfaced
  });

  it("404s an unknown id and records the miss", async () => {
    const res = await ui(srv.baseUrl, "/record?id=01J9Z6H8Q0X4K3M2N1P5R7T9ZZ");
    expect(res.status).toBe(404);
    expect(srv.telemetry.events().at(-1)).toMatchObject({ action: "get", hit: false });
  });

  it("400s a detail request with no id/path", async () => {
    const res = await ui(srv.baseUrl, "/record");
    expect(res.status).toBe(400);
  });
});

describe("web UI — reverse lookups", () => {
  it("shows the L2 card and record slice for a repo", async () => {
    const res = await ui(srv.baseUrl, "/repo?repo=kry-user");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Repository: kry-user");
    expect(html).toContain("L2"); // compiled card altitude
    expect(srv.telemetry.events().at(-1)).toMatchObject({ action: "by-repo", query: "kry-user" });
  });

  it("shows the L3 trace for a capability", async () => {
    const res = await ui(srv.baseUrl, "/capability?slug=booking");
    const html = await res.text();
    expect(html).toContain("Capability: booking");
    expect(html).toContain("L3");
  });

  it("400s a reverse lookup missing its key", async () => {
    expect((await ui(srv.baseUrl, "/repo")).status).toBe(400);
    expect((await ui(srv.baseUrl, "/concept")).status).toBe(400);
  });

  it("404s an unknown UI path", async () => {
    expect((await ui(srv.baseUrl, "/nope")).status).toBe(404);
  });
});

describe("web UI — stats", () => {
  it("reflects recorded reads in the telemetry view", async () => {
    // Drive a couple of reads, then read /stats — it aggregates the same log.
    await ui(srv.baseUrl, "/search?q=access");
    const res = await ui(srv.baseUrl, "/stats");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Usage telemetry");
    expect(html).toContain("hit rate");
  });
});

describe("web UI — not ready", () => {
  it("answers 503 to an authenticated user while the model is still building", async () => {
    const server = await start({ ready: false, recordCount: 0 }, {});
    try {
      const res = await ui(server.baseUrl, "/");
      expect(res.status).toBe(503);
    } finally {
      await server.close();
    }
  });

  it("still fails closed (401) before readiness when unauthenticated", async () => {
    const server = await start({ ready: false, recordCount: 0 }, {});
    try {
      const res = await ui(server.baseUrl, "/", { anon: true });
      expect(res.status).toBe(401);
    } finally {
      await server.close();
    }
  });
});
