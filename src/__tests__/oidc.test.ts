// Unit tests for parseOidcData — decoding the ALB's x-amzn-oidc-data JWT into an
// identity, and failing closed on anything malformed (http/oidc.ts, docs/PLAN.md §6).

import { describe, it, expect } from "vitest";
import { parseOidcData } from "../http/oidc.js";

/** Build an ALB-style JWT (`header.payload.signature`) with the given claims. */
function oidcData(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "ES256", kid: "abc" })}.${b64(claims)}.${b64("sig")}`;
}

describe("parseOidcData", () => {
  it("reads the email and sub from a well-formed header", () => {
    const identity = parseOidcData(oidcData({ email: "dev@kry.se", sub: "user-123" }));
    expect(identity).toEqual({ email: "dev@kry.se", sub: "user-123" });
  });

  it("reads the email when sub is absent", () => {
    expect(parseOidcData(oidcData({ email: "dev@kry.se" }))).toEqual({ email: "dev@kry.se" });
  });

  it("takes the first value when the header repeats", () => {
    const header = [oidcData({ email: "first@kry.se" }), oidcData({ email: "second@kry.se" })];
    expect(parseOidcData(header)?.email).toBe("first@kry.se");
  });

  it("returns null for a missing header (fail closed)", () => {
    expect(parseOidcData(undefined)).toBeNull();
    expect(parseOidcData("")).toBeNull();
  });

  it("returns null when the JWT is not three segments", () => {
    expect(parseOidcData("not-a-jwt")).toBeNull();
    expect(parseOidcData("only.two")).toBeNull();
  });

  it("returns null when the payload is not JSON", () => {
    const bad = `${Buffer.from("{}").toString("base64url")}.${Buffer.from("{ not json").toString("base64url")}.sig`;
    expect(parseOidcData(bad)).toBeNull();
  });

  it("returns null when the payload carries no email", () => {
    expect(parseOidcData(oidcData({ sub: "user-123" }))).toBeNull();
    expect(parseOidcData(oidcData({ email: "" }))).toBeNull();
  });
});
