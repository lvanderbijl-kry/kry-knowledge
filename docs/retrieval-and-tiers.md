# Retrieval & the three tiers

How records become a small, high-signal surface an agent can query. This is the part most people ask
about, so it goes into the detail: records-vs-pages, the three levels, what happens when a page grows,
and how ranking / staleness work.

## Records vs. pages — the distinction that trips everyone up

Two different things are being counted, and conflating them is the usual confusion:

- **Records** — the append-only log. There are *many* record files per service already. `kry-user`
  might have 40 record files. This layer is **unbounded by design** (see [architecture.md](./architecture.md)).
- **Pages** — the compiled retrieval surface. The curator aggregates all of a service's live records
  into pages. A page is a **digest**, not a file-per-contribution.

So "multiple files per service" is the *normal state* underneath. The tiers below are about **pages**,
not records.

## Altitude = scope (not size, not depth)

A page's tier is decided by **how many repos it covers** — nothing else:

| Level | What it is | Compiled from | Answers |
|------|------------|--------------|---------|
| **L1 — Index** | One scannable row per page; the map of the whole corpus | all pages | "What do we know about? Where do I start?" |
| **L2 — Service cards** | One page per service (or per service + concept, once split) | records scoped to a **single repo** | "What does `kry-user` do?" |
| **L3 — Cross-cutting traces** | One page per cross-cutting feature | records spanning **multiple repos** | "Where do we send SMS?", "How does auth work end-to-end?" |

The curator assigns altitude mechanically from the record's `repos` field: **1 repo → L2, multiple
repos → L3.** Records never declare their own altitude.

Because altitude is *scope*, it is **not** a granularity ladder. A more detailed L2 card does not
"become" L3. There are only ever **three levels.**

## What happens when a page grows too big

This is the most common follow-up, so it's worth stating precisely.

1. The deterministic curator **does not split pages on size alone** — it stays dumb and
   byte-reproducible on purpose.
2. When a compiled page crosses a size threshold (~120 lines), the curator **flags it in the L1
   index** as oversized and **records suggested split seams**, derived from the `concepts` tags on the
   contributing records (e.g. `kry-user` seams into `patient-user-link`, `access-control`,
   `self-patient`).
3. **Acting** on that flag is a two-step, records-only handoff (epic #63):
   - The (deferred) LLM `curate-knowledge` skill reads a flagged page and writes one **concept-scoped
     `synthesis` record** per suggested seam — a digest whose `repos` names the one service and whose
     `concepts` names exactly that one concept.
   - The deterministic curator (chunk S2, issue #65) reacts to that signal mechanically: once a
     service's live records carry **two or more** concept-scoped synthesis records, it compiles
     `service/concept` sub-pages instead of one service page — see below.

### When `kry-user` splits into three, what are they?

**All three stay L2.** Splitting is *within the tier*:

- Scope didn't change — every sub-page is still about the single repo `kry-user` → still L2. It is
  **not** promoted to L3 (L3 means multi-repo).
- What changes is the **page key**: instead of one page keyed `kry-user`, you get three keyed
  `kry-user + concept` (e.g. `kry-user/patient-user-link`, `kry-user/access-control`,
  `kry-user/self-patient`). Every live record for the service fans out to each sub-page its `concepts`
  tags match (a record with no concepts has no sub-page to join).
- The **parent page** — still at `kry-user`'s original path — is rewritten as a **wikilinked index**
  listing the three sub-pages, rather than a records digest. The **L1 index** shows three `kry-user/*`
  rows (one per sub-page); the parent index itself carries no row of its own. The records underneath
  don't move. Revert the split (drop back below two concept-scoped synthesis records) → it recompiles
  back to one page, byte-identical to before the split.

So splitting adds **more L2 pages**; it never creates a fourth tier and never pushes anything to L3.

> **Locked:** the *altitude = scope* invariant, and the `service/concept` split page-key scheme, are
> both fixed in code (`corpus/curator.ts`, chunk S2). What's still deferred is the *decision* to
> split — that's the LLM `curate-knowledge` skill's call, expressed as the concept-scoped synthesis
> records described above.

## Query axes

Retrieval stays answerable along several axes, over both the search index and reverse indexes:

- **by service** → the L2 card (`knowledge_by_repo`)
- **by concept** → records/pages tagged with a concept slug (`knowledge_by_concept`)
- **by capability / function** → records/pages tagged with a capability slug
- **free-text search** → SQLite FTS, with `aliases` bridging messy phrasing to canonical slugs

`knowledge_search` returns the **L1 slice** — matching index rows + FTS hits + relevant pointers, each
with a summary. **Pointers + summaries, not full docs.** The agent then fetches the specific card,
trace, or record it wants. This is what keeps token cost low: the agent decides what to read.

## Ranking — supersede-aware + trust-weighted

(Issue #26.) Retrieval reflects the *current best* claim, not every historical record:

- **Superseded records are excluded** from default search and from the compiled pages. The curator
  follows the `supersedes` chain to the newest record (with a cycle guard). An opt-in flag
  (`--include-superseded`) surfaces history when you want it.
- **Trust boosts ranking**: `canonical` records get a relevance boost so they outrank `proposed` at
  comparable relevance — a **boost, not an absolute sort key**. A much-more-relevant `proposed`
  record is *not* buried beneath a barely-relevant `canonical` one.
- **Co-located claims are surfaced together**: when multiple live (non-superseded) records overlap on
  `repos` ∩ `concepts`, they're shown side by side so the reader sees there is more than one claim.
  (This is surfacing, **not** semantic contradiction detection.)

## Staleness — TTL primary, citation freshness optional

Old claims must be *detectable*, not silently trusted:

- **TTL (primary).** The curator stamps each page a `stale_after` date from a per-altitude default
  (L2 ≈ 6 months, L3 ≈ 3 months), relative to the newest contributing record's `last_verified`. Past
  that date, the page is **flagged stale** in the index and in results — not hidden, just marked.
- **Citation freshness (optional, de-prioritised).** Because each citation stored a `snapshot_sha`,
  a checker can re-resolve `repo/path:line` against current code and flag drift (issue #13). This is a
  precision upgrade on top of TTL, not the primary mechanism.
