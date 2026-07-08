# Lifecycle — add, query, remove

The three things you can do with knowledge, end to end. For the API surface these run over, see
[api-and-auth.md](./api-and-auth.md); for the data shapes, see [data-model.md](./data-model.md).

## Add (write-back)

Capturing a finding is a **single MCP call** — no branch/commit/PR ceremony for the agent. Under the
hood the service runs a fixed pipeline:

```
knowledge_write({title, body, repos, concepts, capabilities, citations, kind})
        │
        ▼
  1. validate        frontmatter + controlled-vocab tags; reject unknown concepts/capabilities
  2. attribute       assign opaque author id (from token subject / OIDC); reject email-shaped values
  3. snapshot        capture snapshot_sha + date for each citation (repo/path:line)
  4. dedup           near-duplicate check → may return a merge / supersede suggestion
  5. append          write the new record file (assign ULID); the log is append-only
  6. compile         curator recompiles affected L1/L2/L3 pages + reverse indexes (deterministic)
  7. persist         git commit → git push (pull-rebase-retry on a push race)
        │
        ▼
  returns: id + any dedup/merge suggestion
```

Notes:

- **New agent writes land as `trust: proposed`.** A light promotion path (automated checks + a
  lightweight async human skim) moves good ones to `canonical`; see [governance](#governance).
- **Concurrency is safe by construction.** Two agents writing about the same service create two
  distinct files, so appends never conflict. The single serialized curator owns page compilation, so
  page writes never race the appends. (See [architecture.md](./architecture.md).)
- **Dedup** doesn't block the write — it returns a *suggestion* (this looks like record X; consider
  superseding/merging), leaving the decision to the writer/curator (issue #12).

## Query (read)

```
knowledge_search(query, {repos?, concepts?, capabilities?, kind?, trust?})
        │
        ▼
  returns the L1 SLICE: matching index rows + FTS hits + relevant pointers,
  each with a summary — pointers + summaries, NOT full documents
        │
        ▼
  agent picks what to read, then:
  knowledge_get(id | path)          → full content of one record / page
  knowledge_by_repo(repo)           → the L2 service card
  knowledge_by_concept(slug)        → everything tagged with a concept
```

The agent stays in control of what to read, so a query costs a small, high-signal payload rather than
a blind top-k dump. Retrieval is **supersede-aware and trust-ranked**, and stale pages are flagged —
see [retrieval-and-tiers.md](./retrieval-and-tiers.md) for ranking and staleness.

## Remove / replace

**Nothing is hard-deleted** — the log is append-only and history is a feature. Removal and correction
happen through three mechanisms instead:

| Mechanism | What it does | Effect on retrieval |
|-----------|--------------|---------------------|
| **Supersede** | A newer record sets `supersedes: <old-id>` | The old record drops out of default search + compiled pages (chain followed to newest, cycle-guarded); still in history, surfaced with `--include-superseded` |
| **Trust** | Promotion `proposed → canonical` (or leaving something `proposed`) | `canonical` is boosted in ranking; unpromoted claims rank lower but remain |
| **Staleness (TTL)** | Curator stamps `stale_after` per altitude (L2 ≈ 6mo, L3 ≈ 3mo) | Past the date, the page is flagged stale in results — detectable, not hidden |

So "removing" a wrong claim means **writing a superseding record**, not editing or deleting the old
one. The correction is itself an auditable, cited contribution, and the git history preserves the full
trail.

### Freshness (optional, later)

Because every citation stored a `snapshot_sha`, a scheduled checker can re-resolve each cited
`repo/path:line` against current code and flag **drift** (the source changed since the claim was
written). This is a precision upgrade on top of TTL, de-prioritised in the plan (issue #13).

## Governance

- **Who promotes `proposed → canonical`, and how light the gate is,** is an open governance question
  (tracked on the epic). The intent is: automated checks + a lightweight async human skim, not a heavy
  review gate — the write path must stay a single frictionless call for agents.
- The corpus repo's git history + PR review is the human-facing audit surface if deeper scrutiny is
  ever needed.
