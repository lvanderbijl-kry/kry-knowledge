import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createServer } from "../index.js";

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  server = createServer({ port: 0, commitHash: "test-sha" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  );
});

describe("health server", () => {
  it("GET /_health returns 200 and {status:'ok', commit}", async () => {
    const res = await fetch(`${baseUrl}/_health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as { status: string; commit: string };
    expect(body.status).toBe("ok");
    expect(body.commit).toBe("test-sha");
  });

  it("serves the health check through the ALB path prefix", async () => {
    const res = await fetch(`${baseUrl}/api/knowledge-service/_health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("ok");
  });

  it("returns 404 for an unknown path", async () => {
    const res = await fetch(`${baseUrl}/does-not-exist`);
    expect(res.status).toBe(404);
  });
});
