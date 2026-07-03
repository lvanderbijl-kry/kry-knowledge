import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteIndex, recordPath } from "../search/SqliteIndex.js";
import { search, toMatchExpression } from "../search/query.js";
import type { Frontmatter, KnowledgeRecord } from "../corpus/schema.js";

// ── fixture corpus ────────────────────────────────────────────────────────────
// A small two-domain corpus (a live service + the test-data generator), enough to
// exercise keyword hits, structured filters, aliases, kinds, trust and facets.

const ID = {
  booking: "01J9Z6H8Q0X4K3M2N1P5R7T9V0",
  link: "01J9Z6H8Q0X4K3M2N1P5R7T9V1",
  access: "01J9Z6H8Q0X4K3M2N1P5R7T9V2",
  synthetic: "01J9Z6H8Q0X4K3M2N1P5R7T9V3",
} as const;

function rec(
  id: string,
  fm: Omit<Frontmatter, "id" | "aliases" | "citations" | "author" | "created" | "last_verified"> &
    Partial<Pick<Frontmatter, "aliases">>,
  body: string,
): KnowledgeRecord {
  return {
    frontmatter: {
      id,
      aliases: [],
      citations: [],
      author: "agent:test",
      created: "2026-07-01",
      last_verified: "2026-07-01",
      ...fm,
    },
    body,
  };
}

const bookingRec = rec(
  ID.booking,
  {
    title: "Booking a video meeting",
    summary: "How a patient books a video appointment.",
    kind: "synthesis",
    trust: "canonical",
    repos: ["kry-meeting"],
    concepts: ["booking-flow"],
    capabilities: ["scheduling"],
    aliases: ["appointment"],
  },
  "The booking service reserves a clinician slot for the requested time.\n",
);

const linkRec = rec(
  ID.link,
  {
    title: "User ↔ Patient link",
    summary: "How patients link to user accounts.",
    kind: "synthesis",
    trust: "canonical",
    repos: ["kry-user"],
    concepts: ["patient-user-link"],
    capabilities: ["access-control"],
  },
  "The link is read as 1:1 today.\n",
);

const accessRec = rec(
  ID.access,
  {
    title: "Record access authorization",
    summary: "Who may read a patient's records.",
    kind: "evidence",
    trust: "proposed",
    repos: ["kry-user"],
    concepts: ["self-patient"],
    capabilities: ["access-control"],
  },
  "IDOR checks enforce that the caller owns the record.\n",
);

const syntheticRec = rec(
  ID.synthetic,
  {
    title: "Generating synthetic patients",
    summary: "How the generator fabricates patient fixtures.",
    kind: "synthesis",
    trust: "proposed",
    repos: ["kry-test-data-generator"],
    concepts: ["synthetic-data"],
    capabilities: ["data-generation"],
  },
  "Faker seeds deterministic personal numbers.\n",
);

const CORPUS = [bookingRec, linkRec, accessRec, syntheticRec];

let index: SqliteIndex;
beforeEach(() => {
  index = SqliteIndex.build(CORPUS);
});
afterEach(() => {
  index.close();
});

const ids = (r: ReturnType<typeof search>) => r.pointers.map((p) => p.id);

describe("toMatchExpression", () => {
  it("quotes and prefixes each token, AND-ing them", () => {
    expect(toMatchExpression("patient booking")).toBe('"patient"* "booking"*');
  });
  it("quotes FTS operator keywords so they match literally", () => {
    expect(toMatchExpression("and or not")).toBe('"and"* "or"* "not"*');
  });
  it("returns null when there is no searchable token", () => {
    expect(toMatchExpression("   ")).toBeNull();
    expect(toMatchExpression("!!!")).toBeNull();
  });
});

describe("keyword search", () => {
  it("returns the record whose text contains a distinctive term", () => {
    expect(ids(search(index, "booking"))).toEqual([ID.booking]);
  });

  it("matches by prefix, so 'book' finds 'booking'", () => {
    expect(ids(search(index, "book"))).toContain(ID.booking);
  });

  it("matches on aliases", () => {
    // "appointment" appears only as an alias of the booking record.
    expect(ids(search(index, "appointment"))).toContain(ID.booking);
  });

  it("ranks a title hit above a summary-only hit", () => {
    const result = search(index, "patient");
    // linkRec has 'Patient' in its title (weight 10); accessRec only in summary (5).
    const order = ids(result);
    expect(order.indexOf(ID.link)).toBeLessThan(order.indexOf(ID.access));
    expect(result.pointers[0]?.score).not.toBeNull();
  });

  it("returns no matches for an absent term", () => {
    const result = search(index, "kubernetes");
    expect(result.total).toBe(0);
    expect(result.pointers).toEqual([]);
  });
});

describe("structured filters", () => {
  it("filters by repo (no query lists the whole repo)", () => {
    const result = search(index, "", { repos: ["kry-user"] });
    expect(result.total).toBe(2);
    expect(ids(result).sort()).toEqual([ID.link, ID.access].sort());
  });

  it("filters by capability", () => {
    expect(ids(search(index, "", { capabilities: ["access-control"] })).sort()).toEqual(
      [ID.link, ID.access].sort(),
    );
  });

  it("filters by kind and by trust", () => {
    // accessRec is the only `evidence` record; the rest are `synthesis`.
    expect(ids(search(index, "", { kind: "evidence" }))).toEqual([ID.access]);
    expect(ids(search(index, "", { trust: "canonical" })).sort()).toEqual(
      [ID.booking, ID.link].sort(),
    );
  });

  it("ANDs a keyword with a filter", () => {
    // 'patient' matches booking/link/access/synthetic; the repo filter narrows to kry-user.
    expect(ids(search(index, "patient", { repos: ["kry-user"] })).sort()).toEqual(
      [ID.link, ID.access].sort(),
    );
  });

  it("ORs values within one facet", () => {
    const result = search(index, "", { repos: ["kry-meeting", "kry-test-data-generator"] });
    expect(ids(result).sort()).toEqual([ID.booking, ID.synthetic].sort());
  });

  it("with no query and no filters, lists the whole corpus ordered by id", () => {
    const result = search(index, "");
    expect(result.match).toBeNull();
    expect(ids(result)).toEqual([ID.booking, ID.link, ID.access, ID.synthetic]);
  });
});

describe("tier-1 slice shape", () => {
  it("returns pointers (id/path/summary/tags), never the record body", () => {
    const p = search(index, "booking").pointers[0]!;
    expect(p.id).toBe(ID.booking);
    expect(p.path).toBe(recordPath(ID.booking));
    expect(p.path).toBe(`records/${ID.booking}.md`);
    expect(p.summary).toBe("How a patient books a video appointment.");
    expect(p.repos).toEqual(["kry-meeting"]);
    expect(p.capabilities).toEqual(["scheduling"]);
    // The body is indexed for search but must never be handed back.
    expect(p).not.toHaveProperty("body");
    expect(JSON.stringify(p)).not.toContain("reserves a clinician slot");
  });

  it("reports matching index entries as facet counts over the full match set", () => {
    const result = search(index, "", { capabilities: ["access-control"] });
    expect(result.facets.repos).toEqual({ "kry-user": 2 });
    expect(result.facets.capabilities).toEqual({ "access-control": 2 });
    expect(result.facets.concepts).toEqual({ "patient-user-link": 1, "self-patient": 1 });
  });

  it("caps pointers at limit but keeps total/facets over the full set", () => {
    const result = search(index, "", { limit: 1 });
    expect(result.pointers).toHaveLength(1);
    expect(result.total).toBe(4);
    expect(result.facets.repos["kry-user"]).toBe(2);
  });
});

describe("incremental update", () => {
  it("reflects a newly added record in subsequent searches", () => {
    const fresh = SqliteIndex.build([bookingRec, linkRec, accessRec]);
    try {
      expect(search(fresh, "synthetic").total).toBe(0);
      fresh.add(syntheticRec);
      expect(ids(search(fresh, "synthetic"))).toEqual([ID.synthetic]);
    } finally {
      fresh.close();
    }
  });

  it("re-adding the same id replaces rather than duplicates it", () => {
    index.add(bookingRec);
    const result = search(index, "booking");
    expect(result.total).toBe(1);
    expect(result.facets.repos["kry-meeting"]).toBe(1);
  });
});

// ── supersede-aware retrieval ───────────────────────────────────────────────────

describe("supersede-aware retrieval", () => {
  const OLD = "01J9Z6H8Q0X4K3M2N1P5R7T9W0";
  const NEW = "01J9Z6H8Q0X4K3M2N1P5R7T9W1";
  const shared = {
    kind: "synthesis" as const,
    trust: "canonical" as const,
    repos: ["kry-x"],
    concepts: ["thing-x"],
    capabilities: ["cap-x"],
  };
  const oldRec = rec(OLD, { title: "Old claim", summary: "old", ...shared }, "quokka body old\n");
  const newRec = rec(
    NEW,
    { title: "New claim", summary: "new", ...shared, supersedes: OLD },
    "quokka body new\n",
  );

  let idx: SqliteIndex;
  beforeEach(() => {
    idx = SqliteIndex.build([oldRec, newRec]);
  });
  afterEach(() => {
    idx.close();
  });

  it("hides a superseded record and keeps the newest by default", () => {
    const r = search(idx, "quokka");
    expect(ids(r)).toEqual([NEW]);
    expect(r.total).toBe(1);
    // Facets over the match set also drop the superseded record.
    expect(r.facets.repos).toEqual({ "kry-x": 1 });
  });

  it("surfaces history with includeSuperseded", () => {
    const r = search(idx, "quokka", { includeSuperseded: true });
    expect(ids(r).sort()).toEqual([OLD, NEW].sort());
    expect(r.total).toBe(2);
  });

  it("the surviving record carries its supersedes pointer", () => {
    const p = search(idx, "quokka").pointers.find((p) => p.id === NEW)!;
    expect(p.supersedes).toBe(OLD);
  });

  it("follows a chain — only the head of A ← B ← C survives", () => {
    const A = "01J9Z6H8Q0X4K3M2N1P5R7T9G0";
    const B = "01J9Z6H8Q0X4K3M2N1P5R7T9G1";
    const C = "01J9Z6H8Q0X4K3M2N1P5R7T9G2";
    const mk = (id: string, sup?: string) =>
      rec(id, { title: "chain", summary: "chain", ...shared, ...(sup ? { supersedes: sup } : {}) }, "numbat\n");
    const chain = SqliteIndex.build([mk(A), mk(B, A), mk(C, B)]);
    try {
      expect(ids(search(chain, "numbat"))).toEqual([C]);
    } finally {
      chain.close();
    }
  });

  it("does not hang on a cycle and drops both nodes by default", () => {
    const A = "01J9Z6H8Q0X4K3M2N1P5R7T9H0";
    const B = "01J9Z6H8Q0X4K3M2N1P5R7T9H1";
    const mk = (id: string, sup: string) =>
      rec(id, { title: "cyc", summary: "cyc", ...shared, supersedes: sup }, "wombat\n");
    const cyclic = SqliteIndex.build([mk(A, B), mk(B, A)]); // A ⇄ B
    try {
      expect(search(cyclic, "wombat").total).toBe(0);
      // include-superseded still returns them (and still terminates).
      expect(search(cyclic, "wombat", { includeSuperseded: true }).total).toBe(2);
    } finally {
      cyclic.close();
    }
  });
});

// ── trust-boosted ranking ───────────────────────────────────────────────────────

describe("trust-boosted ranking", () => {
  const base = {
    kind: "synthesis" as const,
    repos: ["r"],
    concepts: ["c"],
    capabilities: ["cap"],
  };

  it("ranks canonical above proposed at comparable relevance", () => {
    const PROP = "01J9Z6H8Q0X4K3M2N1P5R7T9X0";
    // Canonical id is *higher*, so a plain id tiebreak would rank it LAST — the
    // boost, not id order, must be what floats it to the top.
    const CAN = "01J9Z6H8Q0X4K3M2N1P5R7T9X9";
    const prop = rec(PROP, { title: "Zebra", summary: "zebra zebra", trust: "proposed", ...base }, "zebra\n");
    const can = rec(CAN, { title: "Zebra", summary: "zebra zebra", trust: "canonical", ...base }, "zebra\n");
    const i = SqliteIndex.build([prop, can]);
    try {
      expect(ids(search(i, "zebra"))).toEqual([CAN, PROP]);
    } finally {
      i.close();
    }
  });

  it("does not bury a much-more-relevant proposed under a barely-relevant canonical", () => {
    const PROP = "01J9Z6H8Q0X4K3M2N1P5R7T9Y0";
    const CAN = "01J9Z6H8Q0X4K3M2N1P5R7T9Y1";
    // proposed: term in the title and repeated in the body → very relevant.
    const prop = rec(PROP, { title: "Otter otter otter", summary: "otter otter", trust: "proposed", ...base }, "otter otter otter otter\n");
    // canonical: a single body mention → barely relevant. The 15% boost on a
    // near-zero score cannot overtake the large relevance gap.
    const can = rec(CAN, { title: "Unrelated", summary: "nothing", trust: "canonical", ...base }, "one otter here\n");
    const i = SqliteIndex.build([prop, can]);
    try {
      expect(ids(search(i, "otter"))).toEqual([PROP, CAN]);
    } finally {
      i.close();
    }
  });
});

// ── co-located record surfacing ─────────────────────────────────────────────────

describe("co-located record surfacing", () => {
  it("links live records sharing a repo AND a concept, but not repo-only overlaps", () => {
    const ONE = "01J9Z6H8Q0X4K3M2N1P5R7T9Z0";
    const TWO = "01J9Z6H8Q0X4K3M2N1P5R7T9Z1";
    const THREE = "01J9Z6H8Q0X4K3M2N1P5R7T9Z2";
    const mk = (id: string, concept: string) =>
      rec(
        id,
        { title: "claim", summary: "platypus", kind: "synthesis", trust: "proposed", repos: ["r1"], concepts: [concept], capabilities: ["x"] },
        "platypus\n",
      );
    // ONE and TWO share repo r1 AND concept c1; THREE shares only the repo.
    const i = SqliteIndex.build([mk(ONE, "c1"), mk(TWO, "c1"), mk(THREE, "c2")]);
    try {
      const byId = new Map(search(i, "platypus").pointers.map((p) => [p.id, p.coLocated]));
      expect(byId.get(ONE)).toEqual([TWO]);
      expect(byId.get(TWO)).toEqual([ONE]);
      expect(byId.get(THREE)).toEqual([]);
    } finally {
      i.close();
    }
  });

  it("does not co-locate a superseded record, even in history mode", () => {
    const KEPT = "01J9Z6H8Q0X4K3M2N1P5R7T9K1";
    const GONE = "01J9Z6H8Q0X4K3M2N1P5R7T9K0";
    const mk = (id: string, sup?: string) =>
      rec(
        id,
        { title: "claim", summary: "echidna", kind: "synthesis", trust: "proposed", repos: ["r1"], concepts: ["c1"], capabilities: ["x"], ...(sup ? { supersedes: sup } : {}) },
        "echidna\n",
      );
    // KEPT supersedes GONE; both overlap on repo+concept.
    const i = SqliteIndex.build([mk(GONE), mk(KEPT, GONE)]);
    try {
      const r = search(i, "echidna", { includeSuperseded: true });
      const byId = new Map(r.pointers.map((p) => [p.id, p.coLocated]));
      // GONE is superseded → excluded from co-location; KEPT's only peer is GONE.
      expect(byId.get(GONE)).toEqual([]);
      expect(byId.get(KEPT)).toEqual([]);
    } finally {
      i.close();
    }
  });
});
