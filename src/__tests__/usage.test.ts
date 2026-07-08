// Unit tests for UsageTelemetry — recording query→hit events, the bounded ring
// buffer, the aggregate stats, and its never-throw contract (telemetry/usage.ts).

import { describe, it, expect } from "vitest";
import { UsageTelemetry, type UsageEventInput, type UsageSink, type UsageEvent } from "../telemetry/usage.js";

const hit = (over: Partial<UsageEventInput> = {}): UsageEventInput => ({
  surface: "web",
  action: "search",
  actor: "dev@kry.se",
  query: "access",
  hit: true,
  hits: 2,
  recordIds: ["A", "B"],
  ...over,
});

describe("UsageTelemetry.record + events", () => {
  it("stamps an ISO timestamp from the injected clock", () => {
    const t = new UsageTelemetry({ now: () => new Date("2026-07-03T12:00:00.000Z") });
    t.record(hit());
    expect(t.events()[0].at).toBe("2026-07-03T12:00:00.000Z");
  });

  it("retains events oldest-first and returns a copy", () => {
    const t = new UsageTelemetry();
    t.record(hit({ query: "one" }));
    t.record(hit({ query: "two" }));
    const events = t.events();
    expect(events.map((e) => e.query)).toEqual(["one", "two"]);
    events.pop();
    expect(t.events()).toHaveLength(2); // mutating the copy doesn't affect the log
  });

  it("drops the oldest once the buffer is full", () => {
    const t = new UsageTelemetry({ maxEvents: 2 });
    t.record(hit({ query: "one" }));
    t.record(hit({ query: "two" }));
    t.record(hit({ query: "three" }));
    expect(t.events().map((e) => e.query)).toEqual(["two", "three"]);
  });

  it("mirrors events to a configured sink", () => {
    const written: UsageEvent[] = [];
    const sink: UsageSink = { write: (e) => written.push(e) };
    const t = new UsageTelemetry({ sink });
    t.record(hit());
    expect(written).toHaveLength(1);
    expect(written[0].actor).toBe("dev@kry.se");
  });

  it("never throws when the sink throws — the read must still succeed", () => {
    const sink: UsageSink = { write: () => { throw new Error("dynamo down"); } };
    const t = new UsageTelemetry({ sink });
    expect(() => t.record(hit())).not.toThrow();
    // The buffer still captured the event before the sink failed.
    expect(t.events()).toHaveLength(1);
  });
});

describe("UsageTelemetry.stats", () => {
  it("is all-zero for an empty log", () => {
    const s = new UsageTelemetry().stats();
    expect(s).toMatchObject({ events: 0, hits: 0, misses: 0, hitRate: 0, recordsAnswered: 0 });
  });

  it("computes hit rate, coverage, and per-action counts", () => {
    const t = new UsageTelemetry();
    t.record(hit({ recordIds: ["A", "B"] }));
    t.record(hit({ action: "get", recordIds: ["B"] }));
    t.record(hit({ action: "search", hit: false, hits: 0, recordIds: [] }));
    const s = t.stats();
    expect(s.events).toBe(3);
    expect(s.hits).toBe(2);
    expect(s.misses).toBe(1);
    expect(s.hitRate).toBeCloseTo(2 / 3);
    expect(s.recordsAnswered).toBe(2); // distinct A, B
    expect(s.byAction.search).toBe(2);
    expect(s.byAction.get).toBe(1);
  });
});
