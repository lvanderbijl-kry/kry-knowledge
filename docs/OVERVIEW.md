# Kry Knowledge Service — Conceptual Overview

> A one-page map of *what* we're building and *how it behaves*, not how it's implemented.
> This is the entry point to the full [documentation set](./README.md) — see
> [architecture](./architecture.md), [data model](./data-model.md),
> [retrieval & tiers](./retrieval-and-tiers.md), [lifecycle](./lifecycle.md),
> [API & auth](./api-and-auth.md), [deployment](./deployment.md), and the [roadmap](./roadmap.md).
> The authoritative design lives in epic **#1**.

## The problem

Every time a colleague (or their Claude Code agent) works in a repo, they re-research the same
things — what a service does, how the data model actually works, where a capability lives. That
research is expensive to synthesise and it's thrown away after each session. The Knowledge Service is
the fleet's **shared, semantic code-memory**: LLM-synthesised, cited prose about our codebase, stored
once and reused across the org so the corpus **compounds** instead of being re-run per person.

The consumer is an LLM agent, so the service is *agent-native*: a query returns a small, high-signal
set of **pointers + summaries** and lets the agent decide what to read next — never a blind dump of
top-k chunks.

## Two layers

Everything rests on a clean split between what people write and what people read:

- **Records — the evidence log (append-only).** Every contribution is a new file. Two agents writing
  about the same service create two separate files, so **concurrent writes never conflict, by
  construction.** Records are never edited or deleted. Each record is either a `synthesis` (a
  digested claim) or raw `evidence`, carries citations back to source (`repo/path:line`), an opaque
  author id (no PII), and tags for retrieval.

- **Compiled pages — the retrieval surface.** A single, deterministic **curator** is the *only*
  writer of pages. It reads the record log and mechanically compiles it into the three levels below.
  Because one serialized curator owns compilation, page updates never race the append stream.

The source of truth is a **git-backed markdown corpus** — versioned, reviewable, durable, readable by
both humans and LLMs.

## The three levels (altitude)

Pages are organised by *altitude* — how zoomed-out the view is. **The curator assigns altitude
automatically from a record's scope; writers never pick a level.**

| Level | What it is | Built from | Answers |
|------|------------|-----------|---------|
| **L1 — Index** | One scannable row per page; the map of the whole corpus | All pages | "What do we know about? Where do I start?" |
| **L2 — Service cards** | One page per service | Records scoped to a **single repo** | "What does `kry-user` do?" |
| **L3 — Cross-cutting traces** | One page per cross-cutting feature | Records spanning **multiple repos** | "Where do we send SMS?", "How does auth work end-to-end?" |

Queries stay answerable along several axes: **by service** (→ L2), **by concept**, and **by
capability/function** — over both search and the reverse indexes.

**Records vs. pages — the common confusion.** There are always *many* record files per service (the
append-only log is unbounded); the tiers above are the compiled **pages** on top of them. Altitude is
decided by **scope, not size**: 1 repo → L2, multiple repos → L3. When an L2 card grows too big the
curator flags it and suggests split seams (from the `concepts` tags); splitting it into three sub-pages
produces **three L2 pages** (keyed `service/concept`) — it never creates a fourth tier or promotes
anything to L3. There are only ever three levels. Full detail in
[retrieval-and-tiers.md](./retrieval-and-tiers.md).

## How it behaves — add, query, remove

**Add (write-back).** An agent captures a finding in a **single MCP call** — no branch/commit/PR
ceremony. The service validates the tags against a controlled vocabulary, snapshots the citations,
checks for near-duplicates (and suggests a merge/supersede if found), appends the record, and commits
it to the corpus. The curator then recompiles the affected pages. New agent writes land as
`proposed`; a light gate promotes them to `canonical`.

**Query (read).** `knowledge_search` returns the **L1 slice** — matching index rows, search hits, and
relevant pointers with summaries — filterable by repo/concept/capability. The agent then fetches the
specific L2 card, L3 trace, or record it wants. When several live claims overlap on the same
service + concept, they're **surfaced together** so the reader sees there is more than one claim.

**Remove / replace.** Nothing is hard-deleted — the log is append-only and history is a feature.
Instead:

- **Supersede.** A newer record can mark an older one as superseded. Superseded records drop out of
  default search and the compiled pages (the chain is followed to the newest claim), but stay in
  history and can be surfaced on demand.
- **Trust.** `canonical` claims are ranked above `proposed` ones of comparable relevance — a boost,
  not an absolute override.
- **Staleness (TTL).** Every page gets a `stale_after` date (≈6 months for L2, ≈3 months for L3). Past
  that, it's flagged stale in results rather than silently trusted — so old claims are *detectable*,
  not blindly served.

## Design stance

- **Deterministic first.** The curator that builds the three levels uses **no LLM** — it's mechanical
  and byte-reproducible. An LLM "prose curator" is deferred and evidence-gated: we build it only if
  plain search degrades at scale.
- **Reads cut tokens; writes compound.** Reads save re-reading source; writes capture research as a
  byproduct, so coverage grows with use.
- **PII-safe by construction.** Authors are opaque ids; write-time checks and a corpus CI linter keep
  emails/phone numbers out.

**Delivery:** a shared MCP endpoint (plus a read-only web UI) that any Claude Code agent in any repo
can query and write back to, via the `kry-knowledge-service-client` skill (thin, in-context read+write)
and the `kry-research` subagent (isolated-context investigator that embeds the client's guidance) —
see [api-and-auth.md](./api-and-auth.md) for the split (epic #47).
