// ReadModel unit tests: the resident read view search()/get()/reverse-lookups the
// two transports share. Asserts the read surface's semantics directly, off the
// fixture corpus — supersede-exclusion, trust ranking, staleness surfacing, and the
// compiled L2/L3 pages the reverse lookups return.

import { describe, it, expect } from "vitest";
import { ReadModel } from "../read/ReadModel.js";
import { recordPath } from "../search/SqliteIndex.js";
import { CORPUS_LAYOUT } from "../corpus/layout.js";
import {
  AS_OF,
  FIXTURE_RECORDS,
  ID_FRESH_CANONICAL,
  ID_STALE_LIVE,
  ID_MULTI,
  ID_OLD,
  ID_NEW,
  ID_TIE_CANONICAL,
  ID_TIE_PROPOSED,
} from "./fixtures.js";

function build(): ReadModel {
  return ReadModel.build(FIXTURE_RECORDS, { asOf: AS_OF });
}

describe("ReadModel.search", () => {
  it("excludes superseded records by default and includes them in history mode", () => {
    const model = build();
    try {
      const ids = model.search("access").pointers.map((p) => p.id);
      expect(ids).toContain(ID_NEW);
      expect(ids).not.toContain(ID_OLD);

      const withHistory = model.search("access", { includeSuperseded: true }).pointers.map((p) => p.id);
      expect(withHistory).toContain(ID_OLD);
    } finally {
      model.close();
    }
  });

  it("ranks a canonical record ahead of a text-identical proposed one (trust ranking)", () => {
    const model = build();
    try {
      const ids = model.search("payment retry").pointers.map((p) => p.id);
      expect(ids).toContain(ID_TIE_CANONICAL);
      expect(ids).toContain(ID_TIE_PROPOSED);
      expect(ids.indexOf(ID_TIE_CANONICAL)).toBeLessThan(ids.indexOf(ID_TIE_PROPOSED));
    } finally {
      model.close();
    }
  });

  it("surfaces trust, altitude and staleness on every pointer", () => {
    const model = build();
    try {
      const pointers = model.search("access", { includeSuperseded: true }).pointers;
      const stale = pointers.find((p) => p.id === ID_STALE_LIVE);
      expect(stale).toBeDefined();
      expect(stale!.altitude).toBe("L2");
      expect(stale!.staleAfter).toBe("2024-07-01");
      expect(stale!.stale).toBe(true);
      expect(stale!.trust).toBe("proposed");

      const fresh = pointers.find((p) => p.id === ID_FRESH_CANONICAL);
      expect(fresh!.stale).toBe(false);
      expect(fresh!.staleAfter).toBe("2026-12-01");
      expect(fresh!.trust).toBe("canonical");

      const multi = model.search("booking").pointers.find((p) => p.id === ID_MULTI);
      expect(multi!.altitude).toBe("L3");
      expect(multi!.staleAfter).toBe("2026-09-01");
      expect(multi!.stale).toBe(false);
    } finally {
      model.close();
    }
  });

  it("never returns record bodies in the search slice", () => {
    const model = build();
    try {
      const pointer = model.search("access").pointers[0] as unknown as Record<string, unknown>;
      expect(pointer).not.toHaveProperty("body");
      expect(pointer).not.toHaveProperty("content");
    } finally {
      model.close();
    }
  });
});

describe("ReadModel.get", () => {
  it("resolves a record by ULID id with frontmatter, body and freshness", () => {
    const model = build();
    try {
      const result = model.get(ID_FRESH_CANONICAL);
      expect(result?.type).toBe("record");
      if (result?.type !== "record") throw new Error("expected record");
      expect(result.id).toBe(ID_FRESH_CANONICAL);
      expect(result.frontmatter.title).toBe("Access control in kry-user");
      expect(result.freshness.altitude).toBe("L2");
      expect(result.content).toContain("Access control in kry-user");
    } finally {
      model.close();
    }
  });

  it("resolves the same record by its corpus path", () => {
    const model = build();
    try {
      const byPath = model.get(recordPath(ID_FRESH_CANONICAL));
      expect(byPath?.type).toBe("record");
      if (byPath?.type === "record") expect(byPath.id).toBe(ID_FRESH_CANONICAL);
    } finally {
      model.close();
    }
  });

  it("resolves a compiled L2 page by path", () => {
    const model = build();
    try {
      const page = model.get(`${CORPUS_LAYOUT.compiledL2}/kry-user.md`);
      expect(page?.type).toBe("page");
      if (page?.type === "page") {
        expect(page.page.altitude).toBe("L2");
        expect(page.page.content.length).toBeGreaterThan(0);
      }
    } finally {
      model.close();
    }
  });

  it("returns undefined for an unknown id/path (no filesystem traversal)", () => {
    const model = build();
    try {
      expect(model.get("../../etc/passwd")).toBeUndefined();
      expect(model.get("records/does-not-exist.md")).toBeUndefined();
    } finally {
      model.close();
    }
  });
});

describe("ReadModel reverse lookups", () => {
  it("knowledge_by_repo returns tagged records plus the compiled L2 card", () => {
    const model = build();
    try {
      const result = model.byRepo("kry-user");
      expect(result.kind).toBe("repo");
      expect(result.key).toBe("kry-user");
      const ids = result.pointers.map((p) => p.id);
      expect(ids).toContain(ID_FRESH_CANONICAL);
      expect(ids).not.toContain(ID_OLD); // superseded excluded
      expect(result.page?.altitude).toBe("L2");
    } finally {
      model.close();
    }
  });

  it("knowledge_by_capability returns tagged records plus the compiled L3 trace", () => {
    const model = build();
    try {
      const result = model.byCapability("booking");
      expect(result.kind).toBe("capability");
      expect(result.pointers.map((p) => p.id)).toContain(ID_MULTI);
      expect(result.page?.altitude).toBe("L3");
    } finally {
      model.close();
    }
  });

  it("knowledge_by_concept returns tagged records with no compiled page", () => {
    const model = build();
    try {
      const result = model.byConcept("patient-user-link");
      expect(result.kind).toBe("concept");
      expect(result.pointers.length).toBeGreaterThan(0);
      expect(result.page).toBeNull();
    } finally {
      model.close();
    }
  });
});
