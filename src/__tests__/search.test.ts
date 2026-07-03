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
