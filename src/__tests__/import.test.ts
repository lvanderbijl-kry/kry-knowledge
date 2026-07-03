import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { importRecords, writeCorpus, IMPORT_AUTHOR, IMPORT_DATE } from "../import/importer.js";
import type { SourceCorpus } from "../import/sources.js";
import { CORPUS_LAYOUT } from "../corpus/layout.js";
import { RecordStore } from "../corpus/RecordStore.js";
import { Vocabulary, VocabularyError } from "../corpus/Vocabulary.js";
import { frontmatterSchema } from "../corpus/schema.js";

const vocab = Vocabulary.fromGlossary({
  concepts: [{ slug: "patient-user-link" }],
  capabilities: [{ slug: "access-control" }, { slug: "booking" }],
});

let srcDir: string;

/** Write a source file (creating parent dirs) inside the fixture corpus. */
function writeSource(rel: string, content: string): void {
  const full = path.join(srcDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

/** A fixture corpus over `srcDir` with curation for one of its two files. */
function fixtureCorpus(): SourceCorpus {
  return {
    name: "fixture",
    dir: srcDir,
    defaultRepo: "kry-user",
    docs: {
      "data-model.md": {
        concepts: ["patient-user-link"],
        capabilities: ["access-control"],
        aliases: ["users_patients"],
      },
      // note: "services/booking.md" is deliberately left uncurated.
    },
  };
}

beforeEach(() => {
  srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "import-src-"));
  writeSource("data-model.md", "# Data Model\n\n> The users_patients join table.\n\nbody text");
  writeSource("services/booking.md", "# Booking service\n\nHandles appointments.\n");
});
afterEach(() => {
  fs.rmSync(srcDir, { recursive: true, force: true });
});

describe("importRecords", () => {
  it("retrofits valid frontmatter, derives title/summary, keeps the body", () => {
    const { imported } = importRecords({ corpora: [fixtureCorpus()], vocabulary: vocab });
    const dataModel = imported.find((r) => r.source === "fixture/data-model.md")!;
    const fm = dataModel.record.frontmatter;

    expect(frontmatterSchema.safeParse(fm).success).toBe(true);
    expect(fm.title).toBe("Data Model");
    expect(fm.summary).toBe("The users_patients join table.");
    expect(fm.concepts).toEqual(["patient-user-link"]);
    expect(fm.capabilities).toEqual(["access-control"]);
    expect(fm.aliases).toEqual(["users_patients"]);
    expect(fm.repos).toEqual(["kry-user"]);
    expect(fm.kind).toBe("synthesis");
    expect(fm.trust).toBe("canonical");
    expect(fm.author).toBe(IMPORT_AUTHOR);
    expect(fm.created).toBe(IMPORT_DATE);
    // The body is kept verbatim so FTS can search it.
    expect(dataModel.record.body).toContain("body text");
  });

  it("imports files sorted, with deterministic ids across runs", () => {
    const a = importRecords({ corpora: [fixtureCorpus()], vocabulary: vocab });
    const b = importRecords({ corpora: [fixtureCorpus()], vocabulary: vocab });
    expect(a.imported.map((r) => r.source)).toEqual(["fixture/data-model.md", "fixture/services/booking.md"]);
    expect(a.imported.map((r) => r.record.frontmatter.id)).toEqual(
      b.imported.map((r) => r.record.frontmatter.id),
    );
    // ids are ascending (records are stably ordered by id downstream).
    const [id0, id1] = a.imported.map((r) => r.record.frontmatter.id);
    expect(id0 < id1).toBe(true);
  });

  it("warns about a file with no curated metadata but still imports it", () => {
    const { imported, warnings } = importRecords({ corpora: [fixtureCorpus()], vocabulary: vocab });
    expect(warnings.map((w) => w.source)).toEqual(["fixture/services/booking.md"]);
    const booking = imported.find((r) => r.source === "fixture/services/booking.md")!;
    expect(booking.record.frontmatter.concepts).toEqual([]);
    expect(booking.record.frontmatter.repos).toEqual(["kry-user"]);
  });

  it("warns about curated metadata for a file that no longer exists on disk", () => {
    const corpus = fixtureCorpus();
    (corpus.docs as Record<string, unknown>)["services/renamed-away.md"] = {
      concepts: ["patient-user-link"],
    };
    const { imported, warnings } = importRecords({ corpora: [corpus], vocabulary: vocab });
    // The two real files still import; the stale curation entry is flagged, not imported.
    expect(imported.map((r) => r.source)).toEqual(["fixture/data-model.md", "fixture/services/booking.md"]);
    expect(warnings).toContainEqual({
      source: "fixture/services/renamed-away.md",
      message: "curated metadata for a file that no longer exists on disk",
    });
  });

  it("rejects a curated tag that is not in the vocabulary", () => {
    const corpus = fixtureCorpus();
    (corpus.docs as Record<string, unknown>)["data-model.md"] = { concepts: ["not-a-slug"] };
    expect(() => importRecords({ corpora: [corpus], vocabulary: vocab })).toThrow(VocabularyError);
  });
});

describe("writeCorpus", () => {
  it("writes records/<id>.md and regenerates the manifest + indexes", () => {
    const { imported } = importRecords({ corpora: [fixtureCorpus()], vocabulary: vocab });
    const records = imported.map((r) => r.record);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "import-out-"));
    try {
      writeCorpus(outDir, records);

      // Records round-trip through the store and match what we imported.
      const listed = new RecordStore(outDir).list();
      expect(listed.map((r) => r.frontmatter.id)).toEqual(records.map((r) => r.frontmatter.id));

      // Derived artifacts exist and reference an imported title.
      const manifest = fs.readFileSync(path.join(outDir, CORPUS_LAYOUT.manifest), "utf8");
      expect(manifest).toContain("Data Model");
      expect(fs.existsSync(path.join(outDir, CORPUS_LAYOUT.byConcept))).toBe(true);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("clears a previous records dir (import is a full re-seed)", () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "import-out-"));
    try {
      const recordsDir = path.join(outDir, CORPUS_LAYOUT.records);
      fs.mkdirSync(recordsDir, { recursive: true });
      fs.writeFileSync(path.join(recordsDir, "stale.md"), "junk", "utf8");

      const { imported } = importRecords({ corpora: [fixtureCorpus()], vocabulary: vocab });
      writeCorpus(outDir, imported.map((r) => r.record));

      expect(fs.existsSync(path.join(recordsDir, "stale.md"))).toBe(false);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});
