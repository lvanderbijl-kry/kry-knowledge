import http from "node:http";
import { pathToFileURL } from "node:url";
import { loadConfig, type AppConfig, type CorpusConfig } from "./config/app.js";
import { loadKrySecrets } from "./secrets.js";
import { GitCorpus } from "./corpus/GitCorpus.js";
import { RecordStore } from "./corpus/RecordStore.js";
import { SqliteIndex } from "./search/SqliteIndex.js";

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

/**
 * Boot-time readiness of the corpus search index — a mutable holder the HTTP
 * handler reads so `/_health` reflects the real state. The server starts serving
 * (so the ALB target-group check can reach it during the grace period) before the
 * clone + index build finish; readiness flips to true once the index is built.
 */
export interface IndexState {
  ready: boolean;
  /** Number of records in the built index; 0 until ready. */
  recordCount: number;
  /** Set when the boot build failed, so `/_health` can surface why. */
  error?: string;
}

/** A fresh, not-yet-ready index state. */
export function newIndexState(): IndexState {
  return { ready: false, recordCount: 0 };
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/** Build the request handler bound to the given config and index state. */
export function createRequestHandler(
  config: AppConfig,
  indexState: IndexState,
): http.RequestListener {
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
    // a bare /_health (direct container access) are accepted too. We report 200
    // only once the corpus index is built (ready), 503 while still booting or if
    // the build failed, so the endpoint reflects index readiness + record count.
    if ((path === "/_health" || path === "/health") && method === "GET") {
      sendJson(res, indexState.ready ? 200 : 503, {
        status: indexState.ready ? "ok" : "starting",
        commit: config.commitHash,
        index: {
          ready: indexState.ready,
          records: indexState.recordCount,
          ...(indexState.error ? { error: indexState.error } : {}),
        },
      });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  };
}

/** Create (but do not start) the HTTP server. */
export function createServer(config: AppConfig, indexState: IndexState): http.Server {
  return http.createServer(createRequestHandler(config, indexState));
}

/** Injectable seam so the boot build is testable without shelling out to git. */
export interface BootDeps {
  readonly corpus?: GitCorpus;
}

/**
 * Clone the corpus and build the in-container SQLite index from its records, then
 * flip `indexState` to ready with the record count. Returns the built index (held
 * resident for the read path). Throws on clone/parse failure — the caller records
 * the error on `indexState` so `/_health` can surface it.
 */
export async function bootCorpusIndex(
  corpusConfig: CorpusConfig,
  indexState: IndexState,
  deps: BootDeps = {},
): Promise<SqliteIndex> {
  const corpus = deps.corpus ?? new GitCorpus(corpusConfig);
  const localPath = await corpus.clone();

  const store = new RecordStore(localPath);
  const records = store.list();
  const index = SqliteIndex.build(records);

  indexState.recordCount = records.length;
  indexState.ready = true;
  return index;
}

// The resident corpus index, populated once the boot build completes. The read
// path (search/get endpoints, a later phase) reads through this.
let corpusIndex: SqliteIndex | undefined;

async function main(): Promise<void> {
  // Resolve SSM-backed secrets (e.g. the corpus git-token) into process.env
  // before loadConfig() reads them.
  await loadKrySecrets();
  const config = loadConfig();

  // Start serving immediately so the ALB health check is reachable during the
  // clone + index build (covered by the target group's health-check grace period).
  const indexState = newIndexState();
  const server = createServer(config, indexState);
  server.listen(config.port, () => {
    console.log(
      `[knowledge-service] listening on :${config.port} (commit ${config.commitHash})`,
    );
  });

  try {
    console.log(`[knowledge-service] cloning corpus ${config.corpus.repoUrl}`);
    // Held in-container for the read path (search/get endpoints, wired in a later
    // phase); for now the boot build backs the /_health record count.
    corpusIndex = await bootCorpusIndex(config.corpus, indexState);
    console.log(
      `[knowledge-service] corpus index ready: ${indexState.recordCount} records`,
    );
  } catch (err) {
    indexState.error = err instanceof Error ? err.message : String(err);
    console.error("[knowledge-service] failed to build corpus index:", indexState.error);
  }
}

// Start the server only when this module is executed directly, so tests can
// import the handler without binding a port.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("[knowledge-service] fatal startup error:", err);
    process.exit(1);
  });
}
