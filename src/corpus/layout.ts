// Corpus on-disk layout — the single source of truth for where records live and
// where derived artifacts are (re)generated. Both the read/append store
// (`RecordStore`) and the index/view generators (`generators.ts`) resolve paths
// through this map so the two never drift.
//
// A corpus directory looks like:
//
//     <root>/
//     ├── records/                 # append-only; one markdown-with-frontmatter file per record
//     │   └── <id>.md
//     ├── manifest.md              # ── derived ──┐  one line per record
//     ├── index/                                  │
//     │   ├── by-repo.md           #              │  reverse indexes (tag → records)
//     │   ├── by-concept.md        #              │
//     │   └── by-capability.md     #              │
//     └── views/                                  │  per-repo / per-concept aggregates
//         ├── repos/<repo>.md      #              │
//         └── concepts/<slug>.md   # ────────────┘
//
// Everything under `manifest.md`, `index/` and `views/` is *derived from record
// frontmatter* and never hand-edited — the generators clear and rewrite them.

/** Relative paths (POSIX, forward-slash) of the pieces of a corpus, from its root. */
export const CORPUS_LAYOUT = {
  /** Directory holding the append-only record files. */
  records: "records",
  /** The manifest: one line per record. */
  manifest: "manifest.md",
  /** Directory holding the reverse indexes. */
  index: "index",
  byRepo: "index/by-repo.md",
  byConcept: "index/by-concept.md",
  byCapability: "index/by-capability.md",
  /** Directory holding the aggregate views. */
  views: "views",
  repoViews: "views/repos",
  conceptViews: "views/concepts",
} as const;

/** File extension of a record file (and the views generated from records). */
export const RECORD_EXT = ".md";
