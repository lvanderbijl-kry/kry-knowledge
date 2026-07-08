import http from "node:http";
import { pathToFileURL } from "node:url";
import { loadConfig, type AppConfig, type CorpusConfig } from "./config/app.js";
import { loadKrySecrets } from "./secrets.js";
import { GitCorpus } from "./corpus/GitCorpus.js";
import { RecordStore } from "./corpus/RecordStore.js";
import { ReadModel, type ReadModelOptions } from "./read/ReadModel.js";
import { isAuthorized, authorPrincipal } from "./http/auth.js";
import { dispatchBodyAsync, PARSE_ERROR, type WriteContext } from "./mcp/server.js";
import { WriteService, parseWriteInput, WriteValidationError } from "./write/WriteService.js";
import { PiiRejectedError } from "./write/pii.js";
import { RecordParseError } from "./corpus/schema.js";
import { Vocabulary, VocabularyError } from "./corpus/Vocabulary.js";
import { PushRaceError } from "./corpus/GitCorpus.js";
import { handleWeb } from "./web/server.js";
import { UsageTelemetry } from "./telemetry/usage.js";
import type { RecordKind } from "./corpus/schema.js";
import type { SearchOptions } from "./search/query.js";

/** Actor a machine-facing (bearer-authed) read is attributed to in telemetry. */
const MACHINE_ACTOR = "agent";

// The ALB registers this service under a path prefix and forwards the full
// path. We strip it here so routes can be written as /, /_health, /mcp, … and
// the same handler serves both prefixed (ALB) and bare (direct container /
// health-check) requests.
const SERVICE_BASE = "/api/knowledge-service";

/** Rejection from {@link readBody} when the body exceeds the configured cap → HTTP 413. */
class PayloadTooLargeError extends Error {}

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

/**
 * Mutable holder for the resident {@link ReadModel} the read API serves through.
 * The handler is created before the corpus clone finishes, so it reads `model`
 * lazily: `undefined` until boot completes (the read routes answer 503 meanwhile),
 * then the built model. Sharing one holder lets boot swap the model in without
 * rebuilding the handler.
 */
export interface ReadModelHolder {
  model?: ReadModel;
}

/**
 * Mutable holder for the resident {@link WriteService}. Like {@link ReadModelHolder},
 * it is created before the corpus clone finishes and read lazily by the handler:
 * `undefined` until boot wires the writer (the write routes answer 503 meanwhile),
 * or left `undefined` entirely when the corpus is read-only (no write credential).
 */
export interface WriteServiceHolder {
  writer?: WriteService;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/** 401 for a missing/invalid bearer token on a machine-facing route. */
function sendUnauthorized(res: http.ServerResponse): void {
  res.setHeader("WWW-Authenticate", "Bearer");
  sendJson(res, 401, { error: "unauthorized" });
}

/** Read the whole request body as a UTF-8 string, rejecting once it exceeds `maxBytes`. */
function readBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        // Stop consuming, but leave the socket alive so the caller can still
        // write a 413 response — destroying the request here would tear the
        // connection down before the reply reached the client.
        req.pause();
        reject(new PayloadTooLargeError("payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Collapse a repeatable / comma-separated query param into a trimmed value list. */
function multiParam(url: URL, key: string): string[] | undefined {
  const values = url.searchParams
    .getAll(key)
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
  return values.length > 0 ? values : undefined;
}

/** Build {@link SearchOptions} from a REST `/api/search` query string. */
function restSearchOptions(url: URL): SearchOptions {
  const options: {
    repos?: string[];
    concepts?: string[];
    capabilities?: string[];
    kind?: RecordKind[];
    trust?: string[];
    limit?: number;
    includeSuperseded?: boolean;
  } = {};

  const repos = multiParam(url, "repos");
  if (repos) options.repos = repos;
  const concepts = multiParam(url, "concepts");
  if (concepts) options.concepts = concepts;
  const capabilities = multiParam(url, "capabilities");
  if (capabilities) options.capabilities = capabilities;
  const kind = multiParam(url, "kind");
  if (kind) options.kind = kind as RecordKind[];
  const trust = multiParam(url, "trust");
  if (trust) options.trust = trust;

  const limit = url.searchParams.get("limit");
  if (limit !== null) {
    const n = Number(limit);
    if (Number.isFinite(n) && n >= 1) options.limit = Math.trunc(n);
  }
  const includeSuperseded = url.searchParams.get("includeSuperseded");
  if (includeSuperseded !== null) {
    options.includeSuperseded = includeSuperseded === "true" || includeSuperseded === "1";
  }
  return options;
}

/**
 * The MCP streamable-HTTP endpoint. A POST carries one JSON-RPC message (or a
 * legacy batch array); we answer with a single `application/json` response — no
 * SSE, no server-initiated stream (GET is declined at the router). Bearer-authed
 * (§6): unauthenticated callers get 401 before the body is read.
 */
async function handleMcp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: AppConfig,
  models: ReadModelHolder,
  writers: WriteServiceHolder,
): Promise<void> {
  const method = req.method ?? "GET";
  // Server→client streaming (GET/SSE) is out of scope for this synchronous tool
  // surface — decline it rather than open a stream we never write to.
  if (method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: "method_not_allowed" });
    return;
  }
  if (!isAuthorized(req.headers.authorization, config.mcpBearerToken)) {
    sendUnauthorized(res);
    return;
  }
  if (!models.model) {
    sendJson(res, 503, { error: "starting" });
    return;
  }
  // The write tool is exposed only when the corpus is writable; the author is the
  // opaque principal derived from the (already-validated) bearer credential.
  const author = authorPrincipal(req.headers.authorization, config.mcpBearerToken);
  const writeContext: WriteContext | undefined =
    writers.writer && author ? { writer: writers.writer, author } : undefined;

  let raw: string;
  try {
    raw = await readBody(req, config.maxBodyBytes);
  } catch (err) {
    // An oversized body is a client error, not an internal one — 413, and don't
    // let it bubble to the generic 500 catch in the request handler.
    if (err instanceof PayloadTooLargeError) {
      // Close the connection with the 413: we stopped reading mid-body, so
      // keeping it alive would leave unconsumed bytes for the next request.
      const body = JSON.stringify({ error: "payload_too_large" });
      res.writeHead(413, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        Connection: "close",
      });
      res.end(body);
      return;
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A malformed body has no id to correlate against, so reply with the
    // JSON-RPC parse error under a null id (per spec) at HTTP 400.
    sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: "parse error" } });
    return;
  }

  // Only gate on residency here (still booting → 503); the model itself is resolved
  // fresh per message inside dispatchBodyAsync. A `knowledge_write` earlier in a batch
  // rebuilds and closes the resident model, so a single snapshot taken here would be
  // closed out from under later reads in the same batch.
  if (!models.model) {
    sendJson(res, 503, { error: "starting" });
    return;
  }
  const isBatch = Array.isArray(parsed);
  const responses = await dispatchBodyAsync(() => models.model!, parsed, writeContext);
  // An all-notification body produces no responses → 202 Accepted, no body.
  if (responses.length === 0) {
    res.writeHead(202);
    res.end();
    return;
  }
  sendJson(res, 200, isBatch ? responses : responses[0]);
}

/**
 * The REST mirror of the MCP tools under `/api/*` (§5): `search`, `get`, and the
 * three reverse lookups. Same bearer auth and same {@link ReadModel}, so the two
 * transports return identical slices/pages.
 */
function handleApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: AppConfig,
  model: ReadModel | undefined,
  telemetry: UsageTelemetry,
  path: string,
  url: URL,
): void {
  if (!isAuthorized(req.headers.authorization, config.mcpBearerToken)) {
    sendUnauthorized(res);
    return;
  }
  if ((req.method ?? "GET") !== "GET") {
    res.setHeader("Allow", "GET");
    sendJson(res, 405, { error: "method_not_allowed" });
    return;
  }
  if (!model) {
    sendJson(res, 503, { error: "starting" });
    return;
  }

  const params = url.searchParams;
  switch (path) {
    case "/api/search": {
      const query = params.get("q") ?? params.get("query") ?? "";
      const result = model.search(query, restSearchOptions(url));
      telemetry.record({
        surface: "rest",
        action: "search",
        actor: MACHINE_ACTOR,
        query,
        hit: result.pointers.length > 0,
        hits: result.pointers.length,
        recordIds: result.pointers.map((p) => p.id),
      });
      sendJson(res, 200, result);
      return;
    }
    case "/api/get": {
      const id = params.get("id") ?? undefined;
      const ref = params.get("path") ?? undefined;
      if ((id === undefined) === (ref === undefined)) {
        sendJson(res, 400, { error: "supply exactly one of 'id' or 'path'" });
        return;
      }
      const key = (id ?? ref)!;
      const result = model.get(key);
      telemetry.record({
        surface: "rest",
        action: "get",
        actor: MACHINE_ACTOR,
        query: key,
        hit: result !== undefined,
        hits: result ? 1 : 0,
        recordIds: result?.type === "record" ? [result.id] : [],
      });
      if (!result) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      sendJson(res, 200, result);
      return;
    }
    case "/api/by-repo": {
      const repo = params.get("repo");
      if (!repo) {
        sendJson(res, 400, { error: "'repo' is required" });
        return;
      }
      const lookup = model.byRepo(repo);
      telemetry.record({
        surface: "rest",
        action: "by-repo",
        actor: MACHINE_ACTOR,
        query: repo,
        hit: lookup.pointers.length > 0 || lookup.page !== null,
        hits: lookup.pointers.length + (lookup.page ? 1 : 0),
        recordIds: lookup.pointers.map((p) => p.id),
      });
      sendJson(res, 200, lookup);
      return;
    }
    case "/api/by-concept": {
      const slug = params.get("slug");
      if (!slug) {
        sendJson(res, 400, { error: "'slug' is required" });
        return;
      }
      const lookup = model.byConcept(slug);
      telemetry.record({
        surface: "rest",
        action: "by-concept",
        actor: MACHINE_ACTOR,
        query: slug,
        hit: lookup.pointers.length > 0,
        hits: lookup.pointers.length,
        recordIds: lookup.pointers.map((p) => p.id),
      });
      sendJson(res, 200, lookup);
      return;
    }
    case "/api/by-capability": {
      const slug = params.get("slug");
      if (!slug) {
        sendJson(res, 400, { error: "'slug' is required" });
        return;
      }
      const lookup = model.byCapability(slug);
      telemetry.record({
        surface: "rest",
        action: "by-capability",
        actor: MACHINE_ACTOR,
        query: slug,
        hit: lookup.pointers.length > 0 || lookup.page !== null,
        hits: lookup.pointers.length + (lookup.page ? 1 : 0),
        recordIds: lookup.pointers.map((p) => p.id),
      });
      sendJson(res, 200, lookup);
      return;
    }
    default:
      sendJson(res, 404, { error: "not_found" });
  }
}

/** HTTP status for a write failure: 400 for a bad draft, 409 for a lost push race, else 500. */
function writeErrorStatus(err: unknown): number {
  if (
    err instanceof WriteValidationError ||
    err instanceof PiiRejectedError ||
    err instanceof RecordParseError ||
    err instanceof VocabularyError
  ) {
    return 400;
  }
  if (err instanceof PushRaceError) return 409;
  return 500;
}

/**
 * The REST write endpoint (`POST /api/write`, §5 Phase 3). Bearer-authed; the
 * author is the opaque principal derived from the credential (never the body).
 * Answers 503 whenever no writer is wired — whether still booting or the corpus is
 * read-only. Maps a bad draft to 400, a lost push race to 409.
 */
async function handleWrite(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: AppConfig,
  writer: WriteService | undefined,
): Promise<void> {
  if (!isAuthorized(req.headers.authorization, config.mcpBearerToken)) {
    sendUnauthorized(res);
    return;
  }
  if ((req.method ?? "GET") !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: "method_not_allowed" });
    return;
  }
  if (!writer) {
    // No writer: either still booting, or the corpus is read-only. Either way the
    // caller can't write right now.
    sendJson(res, 503, { error: "write_unavailable" });
    return;
  }
  const author = authorPrincipal(req.headers.authorization, config.mcpBearerToken);
  if (!author) {
    sendUnauthorized(res);
    return;
  }

  let raw: string;
  try {
    raw = await readBody(req, config.maxBodyBytes);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      const body = JSON.stringify({ error: "payload_too_large" });
      res.writeHead(413, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        Connection: "close",
      });
      res.end(body);
      return;
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    sendJson(res, 400, { error: "invalid_json" });
    return;
  }

  try {
    const result = await writer.write(parseWriteInput(parsed), { author });
    sendJson(res, 201, {
      id: result.id,
      path: result.path,
      trust: result.frontmatter.trust,
      author: result.frontmatter.author,
      commit: result.commit,
      candidates: result.candidates,
    });
  } catch (err) {
    const status = writeErrorStatus(err);
    if (status === 500) {
      console.error("[knowledge-service] /api/write internal error:", err);
      sendJson(res, 500, { error: "internal" });
      return;
    }
    sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
  }
}

/** Build the request handler bound to the given config, index state and read model. */
export function createRequestHandler(
  config: AppConfig,
  indexState: IndexState,
  models: ReadModelHolder = {},
  writers: WriteServiceHolder = {},
  telemetry: UsageTelemetry = new UsageTelemetry(),
): http.RequestListener {
  return (req, res) => {
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    // A malformed request target (e.g. bad percent-encoding, invalid host in a
    // protocol-relative target) makes new URL() throw. An uncaught throw in the
    // request listener would crash the process, so reject with 400 instead.
    let url: URL;
    try {
      url = new URL(rawUrl, "http://localhost");
    } catch {
      sendJson(res, 400, { error: "bad_request" });
      return;
    }
    const path = normalisePath(url.pathname);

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

    // Read API — both routes are bearer-authed (§6). Failures inside the async
    // path are caught so a bad request can never crash the process or hang the
    // socket without a response.
    if (path === "/mcp") {
      handleMcp(req, res, config, models, writers).catch((err) => {
        console.error("[knowledge-service] /mcp handler error:", err);
        if (!res.headersSent) sendJson(res, 500, { error: "internal" });
      });
      return;
    }
    // The write route is POST-only and async; keep it ahead of the GET-only read
    // mirror so /api/write isn't swallowed by that handler's 405.
    if (path === "/api/write") {
      handleWrite(req, res, config, writers.writer).catch((err) => {
        console.error("[knowledge-service] /api/write handler error:", err);
        if (!res.headersSent) sendJson(res, 500, { error: "internal" });
      });
      return;
    }
    if (path === "/api" || path.startsWith("/api/")) {
      handleApi(req, res, config, models.model, telemetry, path, url);
      return;
    }

    // Everything else is the human web UI (docs/PLAN.md §5): the browsable,
    // read-only surface behind ALB OIDC. handleWeb enforces the OIDC identity,
    // answers 503 until the model is built, and 405s non-GET (the UI is read-only).
    handleWeb(req, res, models.model, telemetry, path, url);
  };
}

/** Create (but do not start) the HTTP server. */
export function createServer(
  config: AppConfig,
  indexState: IndexState,
  models: ReadModelHolder = {},
  writers: WriteServiceHolder = {},
  telemetry: UsageTelemetry = new UsageTelemetry(),
): http.Server {
  return http.createServer(createRequestHandler(config, indexState, models, writers, telemetry));
}

/** Injectable seam so the boot build is testable without shelling out to git. */
export interface BootDeps {
  readonly corpus?: GitCorpus;
}

/** Reference "today" (ISO `YYYY-MM-DD`) fixed at boot so resident staleness is stable. */
export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Clone the corpus and build the resident {@link ReadModel} from its records
 * (the FTS index + compiled tier + servable artifacts), then flip `indexState`
 * to ready with the record count. Returns the model, held resident for the read
 * path. Throws on clone/parse failure — the caller records the error on
 * `indexState` so `/_health` can surface it.
 */
export async function bootReadModel(
  corpusConfig: CorpusConfig,
  indexState: IndexState,
  options: ReadModelOptions,
  deps: BootDeps = {},
): Promise<ReadModel> {
  const corpus = deps.corpus ?? new GitCorpus(corpusConfig);
  const localPath = await corpus.clone();

  const store = new RecordStore(localPath);
  const records = store.list();
  const model = ReadModel.build(records, options);

  indexState.recordCount = model.recordCount;
  indexState.ready = true;
  return model;
}

async function main(): Promise<void> {
  // Resolve SSM-backed secrets (e.g. the corpus git-token, MCP bearer token)
  // into process.env before loadConfig() reads them.
  await loadKrySecrets();
  const config = loadConfig();

  if (!config.mcpBearerToken) {
    // Fail-closed is enforced in the auth check, but warn loudly: without a token
    // the read API is reachable by no one, which is almost certainly misconfig.
    console.warn(
      "[knowledge-service] MCP_BEARER_TOKEN is unset — /mcp and /api/* will reject every request",
    );
  }

  // Start serving immediately so the ALB health check is reachable during the
  // clone + index build (covered by the target group's health-check grace period).
  const indexState = newIndexState();
  const models: ReadModelHolder = {};
  const writers: WriteServiceHolder = {};
  // One resident telemetry log, shared by the web UI and the REST read path so
  // /stats aggregates every read regardless of transport.
  const telemetry = new UsageTelemetry();
  const server = createServer(config, indexState, models, writers, telemetry);
  server.listen(config.port, () => {
    console.log(
      `[knowledge-service] listening on :${config.port} (commit ${config.commitHash})`,
    );
  });

  const asOf = todayIso();
  try {
    console.log(`[knowledge-service] cloning corpus ${config.corpus.repoUrl}`);
    // Build the corpus once and share it between the read model and the writer, so
    // both operate on the same on-disk checkout (the writer commits + pushes it).
    const corpus = new GitCorpus(config.corpus);
    models.model = await bootReadModel(config.corpus, indexState, { asOf }, { corpus });
    writers.writer = new WriteService({
      corpus,
      root: corpus.localPath,
      vocabulary: loadVocabulary(),
      asOf,
      models,
      indexState,
    });
    console.log(
      `[knowledge-service] corpus index ready: ${indexState.recordCount} records (write path enabled)`,
    );
  } catch (err) {
    indexState.error = err instanceof Error ? err.message : String(err);
    console.error("[knowledge-service] failed to build corpus index:", indexState.error);
  }
}

/**
 * Load the controlled vocabulary that write-time tag validation enforces. A load
 * failure is non-fatal: we log and return `undefined` so writes still work (without
 * the vocab gate) rather than taking the whole write path down over a glossary hiccup.
 */
function loadVocabulary(): Vocabulary | undefined {
  try {
    return Vocabulary.loadSeed();
  } catch (err) {
    console.warn(
      "[knowledge-service] could not load controlled vocabulary; writes will skip tag validation:",
      err instanceof Error ? err.message : String(err),
    );
    return undefined;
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
