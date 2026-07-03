// MCP server — the agent-facing tool surface over the streamable-HTTP transport
// (docs/PLAN.md §5, Phase 2). It exposes the read API as five MCP tools:
// `knowledge_search`, `knowledge_get`, and the three reverse lookups
// (`knowledge_by_repo` / `knowledge_by_concept` / `knowledge_by_capability`).
//
// Transport scope. The MCP streamable-HTTP transport lets a server answer a POST
// carrying a single JSON-RPC request with a single `application/json` response when
// it has no need to stream. Every tool here is synchronous request/response, so we
// implement exactly that subset — no SSE, no server-initiated messages, no session
// state — rather than pulling in the full SDK. This keeps the service to its
// node:http + zero-runtime-deps shape while remaining a conformant MCP endpoint for
// the initialize → tools/list → tools/call flow a client needs. Server→client
// streaming (GET/SSE) is declined at the HTTP layer (see the request handler).
//
// `dispatch()` is transport-agnostic (message in → JSON-RPC reply, or `null` for a
// notification) so it is unit-testable without HTTP; the HTTP framing lives in
// index.ts.

import { RECORD_KINDS, type RecordKind } from "../corpus/schema.js";
import type { SearchOptions } from "../search/query.js";
import type { ReadModel } from "../read/ReadModel.js";
import { parseWriteInput, type WriteService } from "../write/WriteService.js";

/**
 * Write capability for the dispatch layer: the append service plus the opaque
 * author principal resolved from the authenticated caller. Supplied only on the
 * write-enabled transport path — read-only dispatch omits it, and then
 * `knowledge_write` is neither advertised nor callable.
 */
export interface WriteContext {
  readonly writer: WriteService;
  readonly author: string;
}

/** The single MCP protocol version we implement; advertised on initialize. */
export const PROTOCOL_VERSION = "2025-06-18";

const SERVER_INFO = { name: "knowledge-service", version: "0.1.0" } as const;

// ── JSON-RPC 2.0 shapes ─────────────────────────────────────────────────────────

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  /** Absent on a notification. */
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcSuccess {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result: unknown;
}

export interface JsonRpcError {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly error: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

// Standard JSON-RPC error codes (subset).
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

function success(id: string | number | null, result: unknown): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

function failure(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcError {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
}

// ── tool definitions (advertised by tools/list) ─────────────────────────────────

const TAG_ARRAY = { type: "array", items: { type: "string" } } as const;

/** The five read tools, with JSON-Schema input contracts for `tools/list`. */
export const TOOL_DEFINITIONS = [
  {
    name: "knowledge_search",
    description:
      "Search the corpus for the tier-1 slice: ranked pointers (id, path, title, summary, tags) " +
      "plus facet counts — never full bodies. Supersede-aware and trust-ranked; each pointer carries " +
      "trust, page altitude (L2/L3) and a stale_after/stale freshness signal. Filters narrow structurally.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Free-text query. Empty string lists (optionally filtered)." },
        repos: TAG_ARRAY,
        concepts: TAG_ARRAY,
        capabilities: TAG_ARRAY,
        kind: { type: "string", enum: [...RECORD_KINDS] },
        trust: { type: "string", enum: ["proposed", "canonical"] },
        limit: { type: "integer", minimum: 1 },
        includeSuperseded: { type: "boolean" },
      },
      required: ["query"],
    },
  },
  {
    name: "knowledge_get",
    description:
      "Fetch the full content of one record (by ULID id or records/<id>.md path) or a compiled page / " +
      "derived artifact (by corpus-relative path, e.g. compiled/l2/<repo>.md). Supply exactly one of id or path.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "A record ULID." },
        path: { type: "string", description: "A corpus-relative path (record, compiled page, or artifact)." },
      },
      // Exactly one of id / path — the schema mirrors the runtime check so clients
      // can pre-validate the call.
      oneOf: [{ required: ["id"] }, { required: ["path"] }],
    },
  },
  {
    name: "knowledge_by_repo",
    description:
      "Reverse lookup by service: records tagged with the repo, plus the compiled L2 card for it.",
    inputSchema: {
      type: "object",
      properties: { repo: { type: "string" } },
      required: ["repo"],
    },
  },
  {
    name: "knowledge_by_concept",
    description: "Reverse lookup by concept slug: records tagged with the concept (no compiled page).",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
  },
  {
    name: "knowledge_by_capability",
    description:
      "Reverse lookup by capability slug (function — e.g. access-control / sms / booking / search): " +
      "records tagged with the capability, plus the compiled L3 trace for it.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
  },
] as const;

const TAG_ARRAY_DESC = { ...TAG_ARRAY, description: "A string, or an array of strings." } as const;

/**
 * The write tool. Advertised (and callable) only on the write-enabled transport
 * path — see {@link dispatchAsync}. `author`, `id`, `trust` and dates are set by
 * the service, never the caller, so they are not inputs here.
 */
export const WRITE_TOOL_DEFINITION = {
  name: "knowledge_write",
  description:
    "Append a knowledge record to the corpus: validates schema + controlled vocabulary, rejects PII, " +
    "snapshots citations, commits and pushes. Attribution (author), id, trust and dates are set by the " +
    "service. Returns the new record's id plus any dedup/supersede candidates — prefer setting " +
    "'supersedes' to replace a near-duplicate over creating a fork.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string" },
      summary: { type: "string" },
      body: { type: "string", description: "The cited prose body of the record." },
      repos: TAG_ARRAY_DESC,
      concepts: TAG_ARRAY_DESC,
      capabilities: TAG_ARRAY_DESC,
      kind: { type: "string", enum: [...RECORD_KINDS] },
      aliases: TAG_ARRAY_DESC,
      citations: {
        type: "array",
        items: {
          type: "object",
          properties: {
            ref: { type: "string", description: "A repo/path:line source location." },
            snapshot_sha: { type: "string", description: "The commit/blob sha the ref was captured against." },
            captured: { type: "string", description: "ISO date (YYYY-MM-DD); defaults to today." },
          },
          required: ["ref", "snapshot_sha"],
        },
      },
      supersedes: { type: "string", description: "ULID of a record this one replaces." },
    },
    required: ["title", "summary", "body", "kind"],
  },
} as const;

// ── argument coercion ─────────────────────────────────────────────────────────

/** Raised for an invalid tool argument; surfaced to the client as a tool error result. */
class ToolArgumentError extends Error {}

function asObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ToolArgumentError("arguments must be an object");
  }
  return value as Record<string, unknown>;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new ToolArgumentError(`'${key}' is required and must be a non-empty string`);
  }
  return value;
}

/** Optional string[] filter: accepts a single string or an array of strings. */
function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value as string[];
  throw new ToolArgumentError(`'${key}' must be a string or array of strings`);
}

/** Build {@link SearchOptions} from a `knowledge_search` arguments object. */
function toSearchOptions(args: Record<string, unknown>): SearchOptions {
  const options: {
    repos?: string[];
    concepts?: string[];
    capabilities?: string[];
    kind?: RecordKind[];
    trust?: string[];
    limit?: number;
    includeSuperseded?: boolean;
  } = {};

  const repos = optionalStringArray(args, "repos");
  if (repos) options.repos = repos;
  const concepts = optionalStringArray(args, "concepts");
  if (concepts) options.concepts = concepts;
  const capabilities = optionalStringArray(args, "capabilities");
  if (capabilities) options.capabilities = capabilities;
  const kind = optionalStringArray(args, "kind");
  if (kind) options.kind = kind as RecordKind[];
  const trust = optionalStringArray(args, "trust");
  if (trust) options.trust = trust;

  if (args["limit"] !== undefined) {
    const limit = Number(args["limit"]);
    if (!Number.isFinite(limit) || limit < 1) {
      throw new ToolArgumentError("'limit' must be a positive number");
    }
    options.limit = Math.trunc(limit);
  }
  if (args["includeSuperseded"] !== undefined) {
    options.includeSuperseded = Boolean(args["includeSuperseded"]);
  }
  return options;
}

// ── tool dispatch ─────────────────────────────────────────────────────────────

/** Run a tool by name against the read model, returning the raw result payload. */
export function callTool(model: ReadModel, name: string, rawArgs: unknown): unknown {
  const args = asObject(rawArgs ?? {});
  switch (name) {
    case "knowledge_search":
      return model.search(requireString(args, "query"), toSearchOptions(args));
    case "knowledge_get": {
      const id = typeof args["id"] === "string" ? (args["id"] as string) : undefined;
      const path = typeof args["path"] === "string" ? (args["path"] as string) : undefined;
      if ((id === undefined) === (path === undefined)) {
        throw new ToolArgumentError("supply exactly one of 'id' or 'path'");
      }
      const result = model.get((id ?? path)!);
      if (!result) throw new ToolArgumentError(`not found: ${id ?? path}`);
      return result;
    }
    case "knowledge_by_repo":
      return model.byRepo(requireString(args, "repo"));
    case "knowledge_by_concept":
      return model.byConcept(requireString(args, "slug"));
    case "knowledge_by_capability":
      return model.byCapability(requireString(args, "slug"));
    default:
      throw new ToolArgumentError(`unknown tool: ${name}`);
  }
}

/** Wrap a tool payload as an MCP `tools/call` result (JSON in a text content block). */
function toolResult(payload: unknown): unknown {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], isError: false };
}

/** Wrap a tool failure as an MCP error *result* (per spec, tool errors aren't protocol errors). */
function toolError(message: string): unknown {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * Dispatch one JSON-RPC message against the read model. Returns the JSON-RPC
 * response, or `null` for a notification (no `id`) — the caller then sends no body.
 * Never throws: malformed input and tool failures become JSON-RPC errors / error
 * results so a single bad message can't crash the transport.
 */
export function dispatch(model: ReadModel, message: unknown): JsonRpcResponse | null {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    return failure(null, INVALID_REQUEST, "invalid JSON-RPC message");
  }
  const request = message as JsonRpcRequest;
  const id = request.id ?? null;
  const isNotification = request.id === undefined;

  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return isNotification ? null : failure(id, INVALID_REQUEST, "invalid JSON-RPC request");
  }

  switch (request.method) {
    case "initialize": {
      // We implement exactly one protocol version, so we always advertise it.
      // Per the MCP spec, when the client requests a version we don't support we
      // must respond with a version we do — echoing an unsupported version back
      // would mislead the client about what the server actually speaks.
      return success(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      });
    }
    // Client lifecycle notifications: acknowledged with no reply.
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return isNotification ? null : success(id, {});
    case "tools/list":
      return isNotification ? null : success(id, { tools: TOOL_DEFINITIONS });
    case "tools/call": {
      if (isNotification) return null;
      const params = (request.params ?? {}) as { name?: unknown; arguments?: unknown };
      if (typeof params.name !== "string") {
        return failure(id, INVALID_PARAMS, "tools/call requires a string 'name'");
      }
      try {
        return success(id, toolResult(callTool(model, params.name, params.arguments)));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Argument/tool errors are reported as MCP error *results*, not JSON-RPC
        // errors, so the model sees them as a tool outcome it can react to.
        if (err instanceof ToolArgumentError) return success(id, toolError(message));
        return failure(id, INVALID_PARAMS, message);
      }
    }
    default:
      return isNotification ? null : failure(id, METHOD_NOT_FOUND, `unknown method: ${request.method}`);
  }
}

/**
 * Dispatch a whole parsed request body: a single message or (legacy) a batch array.
 * Returns the responses to send (notifications drop out), so an all-notification
 * body yields `[]` → the caller replies 202 Accepted with no body.
 */
export function dispatchBody(model: ReadModel, body: unknown): JsonRpcResponse[] {
  const messages = Array.isArray(body) ? body : [body];
  const responses: JsonRpcResponse[] = [];
  for (const message of messages) {
    const response = dispatch(model, message);
    if (response !== null) responses.push(response);
  }
  return responses;
}

/** Run `knowledge_write` and return its raw result payload (id + candidates). */
async function callWriteTool(ctx: WriteContext, rawArgs: unknown): Promise<unknown> {
  const input = parseWriteInput(rawArgs);
  const result = await ctx.writer.write(input, { author: ctx.author });
  return {
    id: result.id,
    path: result.path,
    trust: result.frontmatter.trust,
    author: result.frontmatter.author,
    commit: result.commit,
    candidates: result.candidates,
  };
}

/** Is `message` shaped like a JSON-RPC request object (not a batch/scalar)? */
function isRequestObject(message: unknown): message is JsonRpcRequest {
  return message !== null && typeof message === "object" && !Array.isArray(message);
}

/**
 * Async dispatch: identical to {@link dispatch} for reads, but when a
 * {@link WriteContext} is supplied it also advertises `knowledge_write` in
 * `tools/list` and handles its `tools/call` (which awaits a git push). Every other
 * method — and all dispatch when no write context is present — delegates to the
 * synchronous {@link dispatch}, so the read path is entirely unchanged.
 */
export async function dispatchAsync(
  model: ReadModel,
  message: unknown,
  ctx?: WriteContext,
): Promise<JsonRpcResponse | null> {
  if (ctx && isRequestObject(message) && message.id !== undefined && message.jsonrpc === "2.0") {
    const id = message.id ?? null;
    if (message.method === "tools/list") {
      return success(id, { tools: [...TOOL_DEFINITIONS, WRITE_TOOL_DEFINITION] });
    }
    if (message.method === "tools/call") {
      const params = (message.params ?? {}) as { name?: unknown; arguments?: unknown };
      if (params.name === "knowledge_write") {
        try {
          return success(id, toolResult(await callWriteTool(ctx, params.arguments)));
        } catch (err) {
          // Write failures (validation, PII, vocab, push race, …) are reported as
          // MCP error *results*, not protocol errors — the model reacts to them as a
          // tool outcome. Messages are already token-scrubbed by GitCorpus.
          return success(id, toolError(err instanceof Error ? err.message : String(err)));
        }
      }
    }
  }
  return dispatch(model, message);
}

/**
 * Async counterpart of {@link dispatchBody}: dispatch a single message or a batch,
 * awaiting each (so a `knowledge_write` call completes before we reply). Used by the
 * HTTP transport; notifications drop out just as in {@link dispatchBody}.
 *
 * The current model is resolved *per message* via `getModel`, not captured once: a
 * `knowledge_write` earlier in a batch swaps in a rebuilt model and closes the
 * previous one, so a single captured reference would be closed out from under the
 * reads that follow it in the same batch.
 */
export async function dispatchBodyAsync(
  getModel: () => ReadModel,
  body: unknown,
  ctx?: WriteContext,
): Promise<JsonRpcResponse[]> {
  const messages = Array.isArray(body) ? body : [body];
  const responses: JsonRpcResponse[] = [];
  for (const message of messages) {
    const response = await dispatchAsync(getModel(), message, ctx);
    if (response !== null) responses.push(response);
  }
  return responses;
}

export { PARSE_ERROR, INVALID_REQUEST };
