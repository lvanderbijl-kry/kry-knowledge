// Bearer-token auth unit tests (src/http/auth.ts): the fail-closed, constant-time
// check guarding /mcp and /api/* (docs/PLAN.md §6).

import { describe, it, expect } from "vitest";
import { isAuthorized } from "../http/auth.js";

const TOKEN = "s3cret-token";

describe("isAuthorized", () => {
  it("accepts a matching Bearer token", () => {
    expect(isAuthorized(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
  });

  it("accepts a case-insensitive scheme", () => {
    expect(isAuthorized(`bearer ${TOKEN}`, TOKEN)).toBe(true);
  });

  it("fails closed when no token is configured", () => {
    expect(isAuthorized(`Bearer ${TOKEN}`, undefined)).toBe(false);
    expect(isAuthorized(`Bearer ${TOKEN}`, "")).toBe(false);
  });

  it("rejects a missing or malformed header", () => {
    expect(isAuthorized(undefined, TOKEN)).toBe(false);
    expect(isAuthorized(TOKEN, TOKEN)).toBe(false); // no scheme
    expect(isAuthorized("Basic abc", TOKEN)).toBe(false);
  });

  it("rejects a wrong token (including a length mismatch)", () => {
    expect(isAuthorized("Bearer wrong", TOKEN)).toBe(false);
    expect(isAuthorized(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
  });

  it("rejects a token with embedded or trailing whitespace", () => {
    // The token is a single non-whitespace run; a space means the header isn't a
    // well-formed `Bearer <token>` and must not be treated as the secret.
    expect(isAuthorized(`Bearer ${TOKEN} extra`, TOKEN)).toBe(false);
    expect(isAuthorized(`Bearer ${TOKEN} `, TOKEN)).toBe(false);
  });
});
