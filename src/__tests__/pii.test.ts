// PII gate unit tests (work issue #11): the deterministic email/phone detector the
// write path runs over a record's free text. Verifies it catches PII, reports the
// field + kind (never the value), and doesn't fire on the numerics that legitimately
// appear in technical prose (dates, line numbers, ports, short ids).

import { describe, it, expect } from "vitest";
import { detectPii, assertNoPii, PiiRejectedError } from "../write/pii.js";

describe("detectPii", () => {
  it("flags an email address, naming the field and kind (not the value)", () => {
    const findings = detectPii({ body: "reach me at jane.doe@example.com please" });
    expect(findings).toEqual([{ field: "body", kind: "email" }]);
    // The value never appears in the finding.
    expect(JSON.stringify(findings)).not.toContain("jane.doe");
  });

  it("flags an international phone number", () => {
    expect(detectPii({ summary: "on call: +46 70 123 45 67" })).toEqual([
      { field: "summary", kind: "phone-number" },
    ]);
  });

  it("flags a local (no country code) phone number", () => {
    expect(detectPii({ title: "ring 070-123 45 67" })).toEqual([
      { field: "title", kind: "phone-number" },
    ]);
  });

  it("reports each offending field separately", () => {
    const findings = detectPii({
      title: "clean title",
      summary: "mail ops@kry.se",
      body: "call +46701234567",
    });
    expect(findings).toEqual([
      { field: "summary", kind: "email" },
      { field: "body", kind: "phone-number" },
    ]);
  });

  it("does not fire on numerics common in technical prose", () => {
    expect(
      detectPii({
        body:
          "As of 2026-07-03 the handler at server.ts:1234 binds port 8080; " +
          "see record 12345 and commit a1b2c3d.",
      }),
    ).toEqual([]);
  });

  it("returns nothing for clean text", () => {
    expect(detectPii({ title: "Patient user link", summary: "How the m:n link works" })).toEqual(
      [],
    );
  });
});

describe("assertNoPii", () => {
  it("throws PiiRejectedError naming the fields, without leaking the value", () => {
    try {
      assertNoPii({ body: "email admin@kry.se now" });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(PiiRejectedError);
      expect((err as PiiRejectedError).message).toContain("body: email");
      expect((err as PiiRejectedError).message).not.toContain("admin@kry.se");
    }
  });

  it("is a no-op for clean fields", () => {
    expect(() => assertNoPii({ title: "clean", summary: "also clean" })).not.toThrow();
  });
});
