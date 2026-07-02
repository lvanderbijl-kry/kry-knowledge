import { describe, it, expect } from "vitest";
import { ulid, monotonicUlidFactory } from "../corpus/ulid.js";

// Mirrors the ULID regex enforced in schema.ts.
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

describe("ulid", () => {
  it("produces a 26-char Crockford-base32 string", () => {
    const id = ulid(1_700_000_000_000, () => 0.5);
    expect(id).toHaveLength(26);
    expect(id).toMatch(ULID_RE);
  });

  it("encodes the timestamp in the sortable 10-char prefix", () => {
    const rng = () => 0; // zero the random tail so only the prefix varies
    const earlier = ulid(1_700_000_000_000, rng);
    const later = ulid(1_700_000_000_001, rng);
    expect(later.slice(0, 10) > earlier.slice(0, 10)).toBe(true);
    expect(later > earlier).toBe(true);
  });

  it("rejects an out-of-range timestamp", () => {
    expect(() => ulid(-1)).toThrow(RangeError);
    expect(() => ulid(2 ** 48)).toThrow(RangeError);
  });
});

describe("monotonicUlidFactory", () => {
  it("is strictly increasing within a single millisecond", () => {
    const next = monotonicUlidFactory(
      () => 1_700_000_000_000, // clock frozen
      () => 0, // random tail starts all-zero, then increments
    );
    const ids = [next(), next(), next()];
    expect(ids).toHaveLength(new Set(ids).size); // unique
    expect([...ids].sort()).toEqual(ids); // already ascending
    ids.forEach((id) => expect(id).toMatch(ULID_RE));
  });
});
