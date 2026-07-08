# Architecture

How the service is shaped and why. For the conceptual pitch see [OVERVIEW.md](./OVERVIEW.md); for the
tier/retrieval detail see [retrieval-and-tiers.md](./retrieval-and-tiers.md).

## The two layers

The whole design rests on separating **what people write** from **what people read**.

```
        writers (agents/humans)                      readers (agents/humans)
                 │                                            ▲
                 │ append a record                            │ query the surface
                 ▼                                            │
   ┌─────────────────────────────┐        ┌──────────────────────────────────┐
   │  LAYER 1 — RECORDS           │        │  LAYER 2 — COMPILED PAGES         │
   │  the evidence log            │        │  the retrieval surface            │
   │                              │  curator │                                  │
   │  • one file per contribution │ ───────▶ │  • L1 index (map)                │
   │  • append-only, never edited │  compiles│  • L2 per-service cards          │
   │  • conflict-free by design   │        │  • L3 cross-cutting traces        │
   │  • the source of truth       │        │  • derived; disposable            │
   └─────────────────────────────┘        └──────────────────────────────────┘
```

### Layer 1 — records (the evidence log)

- Every contribution is a **new markdown file** with YAML frontmatter (see [data-model.md](./data-model.md)).
- The log is **append-only**: records are never edited or deleted in place. Correction happens by
  *superseding* (a new record marks an old one obsolete) — see [lifecycle.md](./lifecycle.md).
- Because each write is a distinct file, **two agents writing about the same service produce two
  separate files → zero merge conflicts by construction.** This "conflict-free concurrent write" is a
  firm requirement, not a nice-to-have.
- Records are the **source of truth.** Everything else is derived and can be rebuilt from them.

### Layer 2 — compiled pages (the retrieval surface)

- A single, deterministic **curator** reads the record log and compiles it into the three-tier
  retrieval surface (L1/L2/L3).
- Pages are **derived artifacts** — never hand-edited. Reverting the inputs recompiles the outputs.
- The compilation is **byte-reproducible**: same records in → identical pages out, on every run.

## The curator

- **Single writer of pages.** Writers only ever *append records*; the curator is the *only* thing
  that writes pages. Because it runs serialized, page updates never race the append stream.
- **Deterministic first — no LLM.** The structural curator is mechanical: it buckets records by
  scope, assigns altitude, stamps staleness, and flags oversized pages. This keeps compilation cheap,
  predictable, and reproducible.
- **LLM prose curation is deferred and evidence-gated.** A future `curate-knowledge` skill would do
  the judgement-heavy work (rewriting prose, *acting* on split flags). It is explicitly **not built
  yet** — we build it only if plain search + the structural curator demonstrably degrade at scale.
  See [roadmap.md](./roadmap.md).

## Storage — git-backed corpus + in-container index

The **source of truth is a git repo** (`webbhalsa/kry-knowledge`), separate from this service's code.
Git gives us versioning, reviewable diffs, human+LLM readability, and durability — the properties the
whole design leans on.

The service runs on **ECS Fargate** (ephemeral filesystem), so it treats git as the durable store:

1. **Boot** — clone the corpus into the container; build a **SQLite FTS** search index from it.
2. **Read** — serve from the in-container index + files (fast, cheap, derived).
3. **Write** — write the new record file → recompile affected pages + index → `git commit` →
   `git push` (with **pull-rebase-retry** on a push race).
4. **Durability** — lives in the git remote + history. Losing the container loses nothing.

### Concurrency: single writer to start

The service runs **one task (`desired_count = 1`)** initially — a single writer is the simplest
correct model and avoids two tasks diverging the working tree. Reads are cheap. The documented
scale-out path (not built now) is an **EFS-mounted shared working copy** if read load or boot time
grows.

### Why not DynamoDB (like release-monitor)?

Git is kept deliberately for versioning / review / readable diffs / durability. DynamoDB is retained
only as an *option* for ephemeral operational data (usage telemetry, a write lock). The record model
would port to DynamoDB cleanly if the git dependency ever proved too heavy — but that abandons
review/versioning, so it's a fallback, not the plan.

## Service internals (TypeScript, mirrors release-monitor)

```
src/
├── index.ts              # boot: fetch secrets (SSM) → clone corpus → build index → start server
├── config/               # env + required-var validation
├── corpus/
│   ├── GitCorpus         # clone / commit / push / pull-rebase-retry
│   ├── RecordStore       # read/append records, assign ids
│   ├── schema            # frontmatter schema + controlled-vocab validation
│   ├── Vocabulary        # glossary of concept/capability slugs + aliases
│   ├── generators        # the structural curator: recompile L1/L2/L3 + reverse indexes
│   └── dedup             # near-duplicate detection at write time
├── search/               # SQLite FTS5 index + query → L1 slice
├── freshness/            # re-resolve citations vs current code, flag drift (optional)
├── mcp/                  # MCP streamable-HTTP transport + tool defs
├── web/                  # node:http; REST + read-only human UI (OIDC email attribution)
└── telemetry/            # log query→hit for measuring token savings
```

See [deployment.md](./deployment.md) for the infra that runs this.
