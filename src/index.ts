import http from "node:http";
import { pathToFileURL } from "node:url";
import { loadConfig, type AppConfig } from "./config/app.js";

// The ALB registers this service under a path prefix and forwards the full
// path. We strip it here so routes can be written as /, /_health, /mcp, … and
// the same handler serves both prefixed (ALB) and bare (direct container /
// health-check) requests.
const SERVICE_BASE = "/api/knowledge-service";

/** Strip the ALB service-base prefix from an incoming path. */
export function normalisePath(raw: string): string {
  if (raw === SERVICE_BASE || raw === SERVICE_BASE + "/") return "/";
  if (raw.startsWith(SERVICE_BASE + "/")) return raw.slice(SERVICE_BASE.length);
  return raw;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/** Build the request handler bound to the given config. */
export function createRequestHandler(config: AppConfig): http.RequestListener {
  return (req, res) => {
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    // A malformed request target (e.g. bad percent-encoding, invalid host in a
    // protocol-relative target) makes new URL() throw. An uncaught throw in the
    // request listener would crash the process, so reject with 400 instead.
    let path: string;
    try {
      path = normalisePath(new URL(rawUrl, "http://localhost").pathname);
    } catch {
      sendJson(res, 400, { error: "bad_request" });
      return;
    }

    // Health check. The ALB target-group health check hits
    // /api/knowledge-service/_health, which normalises to /_health; /health and
    // a bare /_health (direct container access) are accepted too.
    if ((path === "/_health" || path === "/health") && method === "GET") {
      sendJson(res, 200, { status: "ok", commit: config.commitHash });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  };
}

/** Create (but do not start) the HTTP server. */
export function createServer(config: AppConfig): http.Server {
  return http.createServer(createRequestHandler(config));
}

function main(): void {
  const config = loadConfig();
  const server = createServer(config);
  server.listen(config.port, () => {
    console.log(
      `[knowledge-service] listening on :${config.port} (commit ${config.commitHash})`
    );
  });
}

// Start the server only when this module is executed directly, so tests can
// import the handler without binding a port.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
