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
//     ├── views/                                  │  per-repo / per-concept aggregates
//     │   ├── repos/<repo>.md      #              │
//     │   └── concepts/<slug>.md   # ────────────┘
//     └── compiled/                # ── curated ──┐  the structural curator's tiered
//         ├── index.md             #  L1          │  surface (see corpus/curator.ts)
//         ├── l2/<repo>.md         #  L2          │  one card per service
//         └── l3/<capability>.md   #  L3 ─────────┘  one trace per cross-cutting feature
//
// Everything under `manifest.md`, `index/`, `views/` and `compiled/` is *derived from
// record frontmatter* and never hand-edited — the generators/curator clear and rewrite them.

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
  /** Directory holding the structural curator's compiled tier (L1/L2/L3). */
  compiled: "compiled",
  /** The L1 index: one row per compiled page, with staleness + split flags. */
  compiledIndex: "compiled/index.md",
  /** Directory holding the per-service L2 cards. */
  compiledL2: "compiled/l2",
  /** Directory holding the per-feature cross-cutting L3 traces. */
  compiledL3: "compiled/l3",
} as const;

/** File extension of a record file (and the views generated from records). */
export const RECORD_EXT = ".md";
