// MCP dispatch tests: exercise the transport-agnostic JSON-RPC layer (dispatch /
// dispatchBody / callTool) directly against a ReadModel, without HTTP framing.
// Covers the initialize → tools/list → tools/call lifecycle, notifications, and
// the error paths (unknown method/tool, bad arguments, malformed message).

import { describe, it, expect } from "vitest";
import { ReadModel } from "../read/ReadModel.js";
import {
  dispatch,
  dispatchBody,
  TOOL_DEFINITIONS,
  PROTOCOL_VERSION,
  type JsonRpcSuccess,
  type JsonRpcError,
} from "../mcp/server.js";
import { AS_OF, FIXTURE_RECORDS, ID_FRESH_CANONICAL, ID_MULTI, ID_STALE_LIVE } from "./fixtures.js";

function build(): ReadModel {
  return ReadModel.build(FIXTURE_RECORDS, { asOf: AS_OF });
}

/** Extract the JSON payload from a successful tools/call result. */
function toolPayload(response: unknown): { payload: unknown; isError: boolean } {
  const result = (response as JsonRpcSuccess).result as {
    content: Array<{ type: string; text: string }>;
    isError: boolean;
  };
  return { payload: result.isError ? result.content[0].text : JSON.parse(result.content[0].text), isError: result.isError };
}

describe("dispatch — lifecycle", () => {
  it("initialize echoes the client protocol version and advertises tools", () => {
    const model = build();
    try {
      const res = dispatch(model, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: PROTOCOL_VERSION },
      }) as JsonRpcSuccess;
      const result = res.result as { protocolVersion: string; capabilities: { tools: unknown }; serverInfo: { name: string } };
      expect(result.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(result.capabilities.tools).toBeDefined();
      expect(result.serverInfo.name).toBe("knowledge-service");
    } finally {
      model.close();
    }
  });

  it("tools/list advertises the five read tools", () => {
    const model = build();
    try {
      const res = dispatch(model, { jsonrpc: "2.0", id: 2, method: "tools/list" }) as JsonRpcSuccess;
      const names = (res.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
      expect(names).toEqual([
        "knowledge_search",
        "knowledge_get",
        "knowledge_by_repo",
        "knowledge_by_concept",
        "knowledge_by_capability",
      ]);
      expect(names).toEqual(TOOL_DEFINITIONS.map((t) => t.name));
    } finally {
      model.close();
    }
  });

  it("returns null for a notification (no id)", () => {
    const model = build();
    try {
      expect(dispatch(model, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    } finally {
      model.close();
    }
  });
});

describe("dispatch — tools/call", () => {
  it("knowledge_search returns freshness-augmented pointers", () => {
    const model = build();
    try {
      const res = dispatch(model, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "knowledge_search", arguments: { query: "access", includeSuperseded: true } },
      });
      const { payload, isError } = toolPayload(res);
      expect(isError).toBe(false);
      const pointers = (payload as { pointers: Array<{ id: string; stale: boolean }> }).pointers;
      expect(pointers.some((p) => p.id === ID_STALE_LIVE && p.stale === true)).toBe(true);
    } finally {
      model.close();
    }
  });

  it("knowledge_get by id returns the full record", () => {
    const model = build();
    try {
      const res = dispatch(model, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "knowledge_get", arguments: { id: ID_FRESH_CANONICAL } },
      });
      const { payload } = toolPayload(res);
      expect((payload as { type: string }).type).toBe("record");
    } finally {
      model.close();
    }
  });

  it("knowledge_by_capability returns the L3 trace page", () => {
    const model = build();
    try {
      const res = dispatch(model, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "knowledge_by_capability", arguments: { slug: "booking" } },
      });
      const { payload } = toolPayload(res);
      const result = payload as { pointers: Array<{ id: string }>; page: { altitude: string } | null };
      expect(result.pointers.map((p) => p.id)).toContain(ID_MULTI);
      expect(result.page?.altitude).toBe("L3");
    } finally {
      model.close();
    }
  });

  it("reports an unknown tool as an MCP error result, not a protocol error", () => {
    const model = build();
    try {
      const res = dispatch(model, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "knowledge_nope", arguments: {} },
      });
      const { isError } = toolPayload(res);
      expect(isError).toBe(true);
    } finally {
      model.close();
    }
  });

  it("reports a bad argument (neither id nor path) as an error result", () => {
    const model = build();
    try {
      const res = dispatch(model, {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "knowledge_get", arguments: {} },
      });
      const { isError, payload } = toolPayload(res);
      expect(isError).toBe(true);
      expect(String(payload)).toContain("exactly one");
    } finally {
      model.close();
    }
  });
});

describe("dispatch — errors", () => {
  it("returns METHOD_NOT_FOUND for an unknown method", () => {
    const model = build();
    try {
      const res = dispatch(model, { jsonrpc: "2.0", id: 8, method: "does/not/exist" }) as JsonRpcError;
      expect(res.error.code).toBe(-32601);
    } finally {
      model.close();
    }
  });

  it("rejects a non-object message as INVALID_REQUEST", () => {
    const model = build();
    try {
      const res = dispatch(model, "not an object") as JsonRpcError;
      expect(res.error.code).toBe(-32600);
    } finally {
      model.close();
    }
  });
});

describe("dispatchBody", () => {
  it("handles a batch, dropping notifications from the response set", () => {
    const model = build();
    try {
      const responses = dispatchBody(model, [
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "ping" },
      ]);
      expect(responses).toHaveLength(2);
      expect((responses[0] as JsonRpcSuccess).id).toBe(1);
      expect((responses[1] as JsonRpcSuccess).id).toBe(2);
    } finally {
      model.close();
    }
  });

  it("returns [] for an all-notification body", () => {
    const model = build();
    try {
      expect(dispatchBody(model, { jsonrpc: "2.0", method: "notifications/initialized" })).toEqual([]);
    } finally {
      model.close();
    }
  });
});
