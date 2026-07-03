import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RecordStore, type RecordDraft } from "../corpus/RecordStore.js";
import { RecordParseError } from "../corpus/schema.js";
import { Vocabulary, VocabularyError } from "../corpus/Vocabulary.js";

const vocab = Vocabulary.fromGlossary({
  concepts: [{ slug: "patient-user-link" }, { slug: "self-patient" }],
  capabilities: [{ slug: "access-control" }],
});

/** A deterministic id factory yielding valid ULIDs in ascending order. */
function seqIds(): () => string {
  let n = 0;
  return () => `01J9Z6H8Q0X4K3M2N1P5R7T9${String(n++).padStart(2, "0")}`;
}

const draft = (over: Partial<RecordDraft> = {}): RecordDraft => ({
  title: "User ↔ Patient link",
  summary: "How patients link to user accounts.",
  kind: "synthesis",
  trust: "proposed",
  repos: ["kry-user"],
  concepts: ["patient-user-link"],
  capabilities: ["access-control"],
  author: "agent:unit-test",
  ...over,
});

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-store-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("RecordStore.append", () => {
  it("assigns a ULID id, defaults dates, and writes records/<id>.md", () => {
    const store = new RecordStore(root, {
      ulid: () => "01J9Z6H8Q0X4K3M2N1P5R7T9V0",
      now: () => new Date("2026-07-02T10:00:00Z"),
    });

    const record = store.append(draft(), "The link is read as 1:1 today.\n");

    expect(record.frontmatter.id).toBe("01J9Z6H8Q0X4K3M2N1P5R7T9V0");
    expect(record.frontmatter.created).toBe("2026-07-02");
    expect(record.frontmatter.last_verified).toBe("2026-07-02");
    expect(record.frontmatter.aliases).toEqual([]);

    const file = path.join(root, "records", "01J9Z6H8Q0X4K3M2N1P5R7T9V0.md");
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toContain("The link is read as 1:1 today.");
  });

  it("honours explicitly supplied dates and citations", () => {
    const store = new RecordStore(root, { ulid: seqIds() });
    const record = store.append(
      draft({
        created: "2026-01-01",
        last_verified: "2026-06-01",
        citations: [{ ref: "kry-user/X.java:1", snapshot_sha: "abc", captured: "2026-01-01" }],
      }),
      "body\n",
    );
    expect(record.frontmatter.created).toBe("2026-01-01");
    expect(record.frontmatter.last_verified).toBe("2026-06-01");
    expect(record.frontmatter.citations).toHaveLength(1);
  });

  it("round-trips: an appended record reads back deep-equal", () => {
    const store = new RecordStore(root, { ulid: () => "01J9Z6H8Q0X4K3M2N1P5R7T9V0" });
    const written = store.append(draft(), "body text\n");
    const read = store.read("01J9Z6H8Q0X4K3M2N1P5R7T9V0");
    expect(read).toEqual(written);
  });

  it("rejects invalid frontmatter and writes nothing", () => {
    const store = new RecordStore(root, { ulid: seqIds() });
    expect(() => store.append(draft({ title: "" }), "body\n")).toThrow(RecordParseError);
    expect(fs.existsSync(path.join(root, "records"))).toBe(false);
  });

  it("rejects an unknown concept slug when a vocabulary is configured", () => {
    const store = new RecordStore(root, { vocabulary: vocab, ulid: seqIds() });
    expect(() => store.append(draft({ concepts: ["not-a-real-concept"] }), "body\n")).toThrow(
      VocabularyError,
    );
  });

  it("accepts known vocab tags when a vocabulary is configured", () => {
    const store = new RecordStore(root, { vocabulary: vocab, ulid: seqIds() });
    expect(() =>
      store.append(draft({ concepts: ["patient-user-link", "self-patient"] }), "body\n"),
    ).not.toThrow();
  });
});

describe("RecordStore.list / read", () => {
  it("returns an empty list for a fresh corpus", () => {
    expect(new RecordStore(root).list()).toEqual([]);
  });

  it("lists all records sorted by id regardless of write order", () => {
    const ids = ["01J9Z6H8Q0X4K3M2N1P5R7T9V2", "01J9Z6H8Q0X4K3M2N1P5R7T9V0", "01J9Z6H8Q0X4K3M2N1P5R7T9V1"];
    let i = 0;
    const store = new RecordStore(root, { ulid: () => ids[i++] });
    for (const _ of ids) store.append(draft(), "b\n");
    expect(store.list().map((r) => r.frontmatter.id)).toEqual([...ids].sort());
  });

  it("read returns undefined for an unknown id", () => {
    expect(new RecordStore(root).read("01J9Z6H8Q0X4K3M2N1P5R7T9V0")).toBeUndefined();
  });

  it("surfaces the filename when a record file is malformed", () => {
    fs.mkdirSync(path.join(root, "records"), { recursive: true });
    fs.writeFileSync(path.join(root, "records", "broken.md"), "no frontmatter here", "utf8");
    expect(() => new RecordStore(root).list()).toThrow(/broken\.md/);
  });
});
