import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { KnowledgeRecord } from "../corpus/schema.js";
import {
  generateArtifacts,
  generateManifest,
  generateRepoIndex,
  generateConceptIndex,
  generateCapabilityIndex,
  writeArtifacts,
  regenerateCorpus,
} from "../corpus/generators.js";
import { RecordStore, type RecordDraft } from "../corpus/RecordStore.js";

/** Build a record straight from frontmatter fields (generators ignore the body). */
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
      created: "2026-07-02",
      last_verified: "2026-07-02",
      ...over,
    },
    body: "prose body\n",
  };
}

const A = rec("01J9Z6H8Q0X4K3M2N1P5R7T9V0", {
  title: "Link",
  repos: ["kry-user", "kry-meeting"],
  concepts: ["patient-user-link", "self-patient"],
  capabilities: ["access-control"],
});
const B = rec("01J9Z6H8Q0X4K3M2N1P5R7T9V1", {
  title: "Booking flow",
  repos: ["kry-meeting"],
  concepts: ["patient-meeting-matching"],
  capabilities: ["booking"],
});

describe("generateManifest", () => {
  it("emits exactly one row per record, sorted by id", () => {
    const md = generateManifest([B, A]);
    const rows = md.split("\n").filter((l) => l.startsWith("| `"));
    expect(rows).toHaveLength(2);
    // A (…V0) sorts before B (…V1)
    expect(rows[0]).toContain("01J9Z6H8Q0X4K3M2N1P5R7T9V0");
    expect(rows[1]).toContain("01J9Z6H8Q0X4K3M2N1P5R7T9V1");
    expect(rows[0]).toContain("Link");
  });

  it("escapes pipes in titles so the table stays well-formed", () => {
    const md = generateManifest([rec("01J9Z6H8Q0X4K3M2N1P5R7T9V0", { title: "a | b" })]);
    expect(md).toContain("a \\| b");
  });
});

describe("reverse indexes", () => {
  it("map repo → docs (a doc appears under every repo it tags)", () => {
    const idx = generateRepoIndex([A, B]);
    expect(idx).toContain("## kry-meeting");
    expect(idx).toContain("## kry-user");
    // kry-meeting is tagged by both A and B
    const meetingSection = idx.split("## kry-meeting")[1].split("## kry-user")[0];
    expect(meetingSection).toContain("01J9Z6H8Q0X4K3M2N1P5R7T9V0");
    expect(meetingSection).toContain("01J9Z6H8Q0X4K3M2N1P5R7T9V1");
  });

  it("map concept → docs", () => {
    const idx = generateConceptIndex([A, B]);
    expect(idx).toContain("## patient-user-link");
    expect(idx).toContain("## self-patient");
    expect(idx).toContain("## patient-meeting-matching");
  });

  it("map capability → docs", () => {
    const idx = generateCapabilityIndex([A, B]);
    expect(idx).toContain("## access-control");
    expect(idx).toContain("## booking");
  });

  it("renders a placeholder rather than empty sections for no records", () => {
    expect(generateRepoIndex([])).toContain("No records yet");
  });
});

describe("generateArtifacts", () => {
  it("produces manifest, three indexes, and a view per repo and per concept", () => {
    const paths = generateArtifacts([A, B]).map((f) => f.path);
    expect(paths).toContain("manifest.md");
    expect(paths).toContain("index/by-repo.md");
    expect(paths).toContain("index/by-concept.md");
    expect(paths).toContain("index/by-capability.md");
    expect(paths).toContain("views/repos/kry-user.md");
    expect(paths).toContain("views/repos/kry-meeting.md");
    expect(paths).toContain("views/concepts/patient-user-link.md");
    expect(paths).toContain("views/concepts/patient-meeting-matching.md");
  });

  it("is deterministic: input order does not affect output", () => {
    expect(generateArtifacts([A, B])).toEqual(generateArtifacts([B, A]));
  });

  it("is idempotent: regenerating the same set is byte-identical", () => {
    const once = generateArtifacts([A, B]);
    const twice = generateArtifacts([A, B]);
    expect(twice).toEqual(once);
  });
});

describe("supersede-aware artifacts", () => {
  const OLD = "01J9Z6H8Q0X4K3M2N1P5R7T9W0";
  const NEW = "01J9Z6H8Q0X4K3M2N1P5R7T9W1";
  const oldRec = rec(OLD, { title: "Old claim" });
  const newRec = rec(NEW, { title: "New claim", supersedes: OLD });

  it("keeps only the surviving record in the manifest", () => {
    const md = generateManifest([oldRec, newRec]);
    const rows = md.split("\n").filter((l) => l.startsWith("| `"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(NEW);
    expect(md).not.toContain(OLD);
  });

  it("excludes superseded records from every derived artifact", () => {
    const all = generateArtifacts([oldRec, newRec])
      .map((f) => f.content)
      .join("\n");
    expect(all).toContain(NEW);
    expect(all).not.toContain(OLD);
  });
});

describe("on-disk regeneration", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-gen-"));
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

  function snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const rel of ["manifest.md", "index/by-repo.md", "index/by-concept.md", "index/by-capability.md"]) {
      out[rel] = fs.readFileSync(path.join(root, rel), "utf8");
    }
    return out;
  }

  it("writes artifacts to disk and re-running yields identical bytes", () => {
    let n = 0;
    const store = new RecordStore(root, {
      ulid: () => `01J9Z6H8Q0X4K3M2N1P5R7T9V${n++}`,
    });
    store.append(draft({ repos: ["kry-user"] }), "b\n");
    store.append(draft({ repos: ["kry-meeting"], concepts: ["self-patient"] }), "b\n");

    regenerateCorpus(root);
    const first = snapshot();
    regenerateCorpus(root);
    const second = snapshot();

    expect(second).toEqual(first);
    expect(first["manifest.md"].split("\n").filter((l) => l.startsWith("| `"))).toHaveLength(2);
    expect(first["index/by-repo.md"]).toContain("## kry-user");
    expect(first["index/by-repo.md"]).toContain("## kry-meeting");
  });

  it("clears stale generated files that no longer correspond to any record", () => {
    // A leftover view from a previous run.
    const stale = path.join(root, "views", "repos", "gone.md");
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, "stale", "utf8");

    writeArtifacts(root, generateArtifacts([A]));

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(path.join(root, "views", "repos", "kry-user.md"))).toBe(true);
  });
});
