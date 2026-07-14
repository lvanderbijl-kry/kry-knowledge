import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { KnowledgeRecord } from "../corpus/schema.js";
import {
  addMonths,
  compilePages,
  curate,
  renderCompiledIndex,
  regenerateCompiled,
  writeCompiled,
  DEFAULT_TTL_MONTHS,
  DEFAULT_SPLIT_THRESHOLD_LINES,
  type CuratorConfig,
} from "../corpus/curator.js";
import { RecordStore, type RecordDraft } from "../corpus/RecordStore.js";

/** Build a record straight from frontmatter fields (the curator ignores the body). */
function rec(
  id: string,
  over: Partial<KnowledgeRecord["frontmatter"]> = {},
): KnowledgeRecord {
  return {
    frontmatter: {
      id,
      title: `Record ${id.slice(-2)}`,
      summary: "A summary.",
      kind: "synthesis",
      trust: "proposed",
      repos: ["kry-user"],
      concepts: ["patient-user-link"],
      capabilities: ["access-control"],
      aliases: [],
      citations: [],
      author: "agent:test",
      created: "2026-01-02",
      last_verified: "2026-01-02",
      ...over,
    },
    body: "prose body\n",
  };
}

const AS_OF = "2026-07-03";
const cfg = (over: Partial<CuratorConfig> = {}): CuratorConfig => ({ asOf: AS_OF, ...over });

// A single-repo record → an L2 card.
const SINGLE = rec("01J9Z6H8Q0X4K3M2N1P5R7T9V0", {
  title: "User link",
  repos: ["kry-user"],
  concepts: ["patient-user-link"],
  capabilities: ["access-control"],
});
// A multi-repo record → an L3 trace, one per capability.
const MULTI = rec("01J9Z6H8Q0X4K3M2N1P5R7T9V1", {
  title: "Booking flow",
  repos: ["kry-user", "kry-meeting"],
  concepts: ["patient-meeting-matching"],
  capabilities: ["booking"],
});

describe("altitude assignment from repos scope", () => {
  it("files a single-repo record into that service's L2 card", () => {
    const pages = compilePages([SINGLE], cfg());
    expect(pages).toHaveLength(1);
    expect(pages[0].altitude).toBe("L2");
    expect(pages[0].key).toBe("kry-user");
    expect(pages[0].path).toBe("compiled/l2/kry-user.md");
    expect(pages[0].records.map((r) => r.frontmatter.id)).toEqual([SINGLE.frontmatter.id]);
  });

  it("files a multi-repo record into an L3 trace, one per capability", () => {
    const multiCap = rec("01J9Z6H8Q0X4K3M2N1P5R7T9V2", {
      repos: ["kry-user", "kry-meeting"],
      capabilities: ["booking", "payment"],
    });
    const pages = compilePages([multiCap], cfg());
    expect(pages.map((p) => [p.altitude, p.key])).toEqual([
      ["L3", "booking"],
      ["L3", "payment"],
    ]);
    expect(pages[0].path).toBe("compiled/l3/booking.md");
  });

  it("does not compile a record with no repo scope", () => {
    const scopeless = rec("01J9Z6H8Q0X4K3M2N1P5R7T9V3", { repos: [] });
    expect(compilePages([scopeless], cfg())).toHaveLength(0);
  });

  it("orders pages L2-then-L3, each by key", () => {
    const pages = compilePages([MULTI, SINGLE], cfg());
    expect(pages.map((p) => `${p.altitude}:${p.key}`)).toEqual([
      "L2:kry-user",
      "L3:booking",
    ]);
  });
});

describe("supersede exclusion", () => {
  it("compiles only live records (reuses supersede logic)", () => {
    const OLD = "01J9Z6H8Q0X4K3M2N1P5R7T9W0";
    const NEW = "01J9Z6H8Q0X4K3M2N1P5R7T9W1";
    const oldRec = rec(OLD, { title: "Old", repos: ["kry-user"] });
    const newRec = rec(NEW, { title: "New", repos: ["kry-user"], supersedes: OLD });
    const all = curate([oldRec, newRec], cfg())
      .map((f) => f.content)
      .join("\n");
    expect(all).toContain(NEW);
    expect(all).not.toContain(OLD);
  });
});

describe("TTL staleness", () => {
  it("stamps stale_after from the newest contributing last_verified + altitude TTL", () => {
    const older = rec("01J9Z6H8Q0X4K3M2N1P5R7T9V0", {
      repos: ["kry-user"],
      last_verified: "2026-01-02",
    });
    const newer = rec("01J9Z6H8Q0X4K3M2N1P5R7T9V1", {
      repos: ["kry-user"],
      last_verified: "2026-03-15",
    });
    const [l2] = compilePages([older, newer], cfg());
    expect(l2.lastVerified).toBe("2026-03-15");
    // L2 TTL is 6 months.
    expect(l2.staleAfter).toBe(addMonths("2026-03-15", DEFAULT_TTL_MONTHS.L2));
    expect(l2.staleAfter).toBe("2026-09-15");
  });

  it("uses the shorter L3 TTL for cross-cutting traces", () => {
    const [l3] = compilePages([MULTI], cfg());
    expect(l3.staleAfter).toBe(addMonths(MULTI.frontmatter.last_verified, DEFAULT_TTL_MONTHS.L3));
  });

  it("marks a page stale once asOf is past stale_after", () => {
    const stale = rec("01J9Z6H8Q0X4K3M2N1P5R7T9V0", {
      repos: ["kry-user"],
      last_verified: "2025-01-01",
    });
    const [page] = compilePages([stale], cfg({ asOf: "2026-07-03" }));
    expect(page.stale).toBe(true);
    expect(page.content).toContain("status: STALE");
    // A fresh page compiled as-of its verification date is not stale.
    const [fresh] = compilePages([stale], cfg({ asOf: "2025-01-02" }));
    expect(fresh.stale).toBe(false);
    expect(fresh.content).toContain("status: current");
  });

  it("staleness surfaces in both the page and the L1 index", () => {
    const stale = rec("01J9Z6H8Q0X4K3M2N1P5R7T9V0", {
      repos: ["kry-user"],
      last_verified: "2025-01-01",
    });
    const pages = compilePages([stale], cfg());
    const index = renderCompiledIndex(pages, cfg());
    expect(index).toContain("| STALE |");
    expect(index).toContain(`as_of: ${AS_OF}`);
  });
});

describe("addMonths", () => {
  it("adds whole months", () => {
    expect(addMonths("2026-01-15", 6)).toBe("2026-07-15");
    expect(addMonths("2026-01-15", 3)).toBe("2026-04-15");
  });

  it("rolls over the year boundary", () => {
    expect(addMonths("2026-10-10", 6)).toBe("2027-04-10");
  });

  it("clamps onto the last day of a shorter target month", () => {
    expect(addMonths("2026-08-31", 6)).toBe("2027-02-28");
  });
});

describe("size-split flagging", () => {
  it("flags an over-threshold page in the index with suggested seams", () => {
    // Two records under one service, each contributing distinct concepts. `evidence`
    // kind (not `synthesis`) so this stays a flag-only scenario — a *flagged* page is
    // not the same as one the (deferred) LLM curator has actually split; see the
    // "split-acting" describe block below for that trigger.
    const r1 = rec("01J9Z6H8Q0X4K3M2N1P5R7T9V0", {
      kind: "evidence",
      repos: ["kry-user"],
      concepts: ["patient-user-link"],
    });
    const r2 = rec("01J9Z6H8Q0X4K3M2N1P5R7T9V1", {
      kind: "evidence",
      repos: ["kry-user"],
      concepts: ["self-patient"],
    });
    // Force the flag with a tiny threshold rather than a huge fixture.
    const pages = compilePages([r1, r2], cfg({ splitThresholdLines: 5 }));
    const page = pages[0];
    expect(page.overThreshold).toBe(true);
    expect(page.seams).toEqual(["patient-user-link", "self-patient"]);

    const index = renderCompiledIndex(pages, cfg({ splitThresholdLines: 5 }));
    expect(index).toContain("over:");
    expect(index).toContain("seams: patient-user-link, self-patient");
  });

  it("does not flag a page under the (default) threshold", () => {
    const [page] = compilePages([SINGLE], cfg());
    expect(DEFAULT_SPLIT_THRESHOLD_LINES).toBeGreaterThan(page.lineCount);
    expect(page.overThreshold).toBe(false);
    expect(renderCompiledIndex([page], cfg())).toContain("| — |");
  });
});

describe("split-acting (service/concept sub-pages)", () => {
  // Two concept-scoped `synthesis` records — this is the (deferred) LLM curator's
  // chunk-K4 output: it acted on a flagged `kry-user` page by writing one digest per
  // suggested seam. That is the trigger this chunk compiles on.
  const linkDigest = rec("01J9Z6H8Q0X4K3M2N1P5R7T9X0", {
    title: "Patient/user link",
    repos: ["kry-user"],
    kind: "synthesis",
    concepts: ["patient-user-link"],
  });
  const selfPatientDigest = rec("01J9Z6H8Q0X4K3M2N1P5R7T9X1", {
    title: "Self-patient",
    repos: ["kry-user"],
    kind: "synthesis",
    concepts: ["self-patient"],
  });

  it("compiles a service with ≥2 concept-scoped synthesis records into service/concept sub-pages", () => {
    const pages = compilePages([linkDigest, selfPatientDigest], cfg());
    expect(pages.map((p) => [p.altitude, p.key])).toEqual([
      ["L2", "kry-user/patient-user-link"],
      ["L2", "kry-user/self-patient"],
    ]);
    expect(pages.map((p) => p.path)).toEqual([
      "compiled/l2/kry-user_patient-user-link.md",
      "compiled/l2/kry-user_self-patient.md",
    ]);
    // Every sub-page is still L2 — splitting is within-tier, never promoted to L3.
    expect(pages.every((p) => p.altitude === "L2")).toBe(true);
  });

  it("fans every live record for the service across its concept sub-pages, not just the digests", () => {
    // A third, non-concept-scoped record (multiple concepts) for the same service.
    const overview = rec("01J9Z6H8Q0X4K3M2N1P5R7T9X2", {
      title: "kry-user overview",
      repos: ["kry-user"],
      kind: "evidence",
      concepts: ["patient-user-link", "self-patient"],
    });
    const pages = compilePages([linkDigest, selfPatientDigest, overview], cfg());
    const byKey = new Map(pages.map((p) => [p.key, p]));
    expect(byKey.get("kry-user/patient-user-link")?.records.map((r) => r.frontmatter.id)).toEqual(
      [linkDigest.frontmatter.id, overview.frontmatter.id].sort(),
    );
    expect(byKey.get("kry-user/self-patient")?.records.map((r) => r.frontmatter.id)).toEqual(
      [selfPatientDigest.frontmatter.id, overview.frontmatter.id].sort(),
    );
  });

  it("renders the parent as a wikilinked index over its sub-pages, at the pre-split path", () => {
    const files = curate([linkDigest, selfPatientDigest], cfg());
    const parent = files.find((f) => f.path === "compiled/l2/kry-user.md");
    expect(parent).toBeDefined();
    expect(parent!.content).toContain("# L2 index: kry-user");
    expect(parent!.content).toContain("[[kry-user/patient-user-link]]");
    expect(parent!.content).toContain("[[kry-user/self-patient]]");
    expect(parent!.content).toContain("compiled/l2/kry-user_patient-user-link.md".split("/").pop()!);
  });

  it("L1 carries one row per sub-page, not one for the parent index", () => {
    const pages = compilePages([linkDigest, selfPatientDigest], cfg());
    const index = renderCompiledIndex(pages, cfg());
    expect(pages).toHaveLength(2);
    expect((index.match(/kry-user\//g) ?? []).length).toBe(2);
    expect(index).not.toContain("| [`kry-user`]");
  });

  it("a single concept-scoped synthesis record is not enough to split", () => {
    const pages = compilePages([linkDigest], cfg());
    expect(pages).toHaveLength(1);
    expect(pages[0].key).toBe("kry-user");
  });

  it("reverting the concept-scoped records recompiles back to the pre-split single page (byte-identical)", () => {
    const overview = rec("01J9Z6H8Q0X4K3M2N1P5R7T9X2", {
      title: "kry-user overview",
      repos: ["kry-user"],
      kind: "evidence",
      concepts: ["patient-user-link", "self-patient"],
    });
    const preSplit = curate([overview], cfg());
    const split = curate([overview, linkDigest, selfPatientDigest], cfg());
    expect(split.some((f) => f.path === "compiled/l2/kry-user_patient-user-link.md")).toBe(true);

    // Remove the concept-scoped digests: back below MIN_SPLIT_CONCEPTS, so the
    // service recompiles to a plain page again — byte-identical to before the split.
    const reverted = curate([overview], cfg());
    expect(reverted).toEqual(preSplit);
  });

  it("leaves a multi-repo record's L3 trace untouched by service splitting", () => {
    const pages = compilePages([linkDigest, selfPatientDigest, MULTI], cfg());
    const l3 = pages.filter((p) => p.altitude === "L3");
    expect(l3.map((p) => p.key)).toEqual(["booking"]);
    expect(l3[0].records.map((r) => r.frontmatter.id)).toEqual([MULTI.frontmatter.id]);
  });

  it("is deterministic: order-independent and idempotent for a split service", () => {
    const once = curate([linkDigest, selfPatientDigest], cfg());
    const reordered = curate([selfPatientDigest, linkDigest], cfg());
    const twice = curate([linkDigest, selfPatientDigest], cfg());
    expect(reordered).toEqual(once);
    expect(twice).toEqual(once);
  });
});

describe("determinism", () => {
  it("is order-independent: input order does not affect output", () => {
    expect(curate([SINGLE, MULTI], cfg())).toEqual(curate([MULTI, SINGLE], cfg()));
  });

  it("is idempotent: recompiling the same inputs is byte-identical", () => {
    const once = curate([SINGLE, MULTI], cfg());
    const twice = curate([SINGLE, MULTI], cfg());
    expect(twice).toEqual(once);
  });

  it("emits the L1 index plus one file per compiled page", () => {
    const paths = curate([SINGLE, MULTI], cfg()).map((f) => f.path);
    expect(paths).toContain("compiled/index.md");
    expect(paths).toContain("compiled/l2/kry-user.md");
    expect(paths).toContain("compiled/l3/booking.md");
  });
});

describe("on-disk compilation", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-curate-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const draft = (over: Partial<RecordDraft>): RecordDraft => ({
    title: "T",
    summary: "S",
    kind: "synthesis",
    trust: "proposed",
    repos: ["kry-user"],
    concepts: ["patient-user-link"],
    capabilities: ["access-control"],
    author: "agent:test",
    ...over,
  });

  it("writes compiled pages and recompiling yields identical bytes", () => {
    let n = 0;
    const store = new RecordStore(root, {
      ulid: () => `01J9Z6H8Q0X4K3M2N1P5R7T9V${n++}`,
    });
    store.append(draft({ repos: ["kry-user"] }), "b\n");
    store.append(draft({ repos: ["kry-user", "kry-meeting"], capabilities: ["booking"] }), "b\n");

    const read = () => ({
      index: fs.readFileSync(path.join(root, "compiled/index.md"), "utf8"),
      l2: fs.readFileSync(path.join(root, "compiled/l2/kry-user.md"), "utf8"),
      l3: fs.readFileSync(path.join(root, "compiled/l3/booking.md"), "utf8"),
    });

    regenerateCompiled(root, cfg());
    const first = read();
    regenerateCompiled(root, cfg());
    const second = read();

    expect(second).toEqual(first);
    expect(first.l2).toContain("# L2: kry-user");
    expect(first.l3).toContain("# L3: booking");
  });

  it("clears stale compiled pages that no longer correspond to any record", () => {
    const stale = path.join(root, "compiled", "l2", "gone.md");
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, "stale", "utf8");

    writeCompiled(root, curate([SINGLE], cfg()));

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(path.join(root, "compiled", "l2", "kry-user.md"))).toBe(true);
  });
});
