# Kry Knowledge Service — Documentation

The Knowledge Service is the Claude Code fleet's **shared, semantic code-memory**: LLM-synthesised,
cited prose about our codebase, stored once in a git-backed corpus and reused across the org so the
same repo never has to be re-researched per person.

> **Status:** design + phased build. The design is settled (epic **#1**, v2); code is landing chunk
> by chunk (see the [roadmap](./roadmap.md)). Nothing is in production yet. Where a doc describes
> behaviour that isn't built, it says so.

## Read in this order

| Doc | What it covers | Audience |
|-----|----------------|----------|
| [OVERVIEW.md](./OVERVIEW.md) | One-page conceptual summary — the elevator pitch | Everyone; start here |
| [architecture.md](./architecture.md) | The two-layer model, the curator, git-backed storage on ECS, and *why* | Engineers |
| [data-model.md](./data-model.md) | The record — frontmatter schema, `kind`, citations, supersede, trust, controlled vocabulary | Engineers, writers |
| [retrieval-and-tiers.md](./retrieval-and-tiers.md) | The three levels (L1/L2/L3), records-vs-pages, page splitting, ranking, staleness | Engineers |
| [lifecycle.md](./lifecycle.md) | End-to-end **add / query / remove** flows | Engineers, consumers |
| [api-and-auth.md](./api-and-auth.md) | MCP tools, REST, the web UI, and the auth model | Consumers, integrators |
| [deployment.md](./deployment.md) | Infra (mirrors release-monitor), CI/CD, secrets, hostnames, concurrency | Operators |
| [roadmap.md](./roadmap.md) | Phased plan, chunk status, deferred/gated work | Everyone |

The original engineering plan lives in [PLAN.md](./PLAN.md); the authoritative design decisions live
in epic **#1**. Where PLAN.md (v1) and these docs disagree, **these docs (v2) win** — v1 still uses
the old conflated `tier` field and email authors, both superseded.

## The idea in three sentences

1. Every research finding is appended as its own **record** file (append-only, so concurrent writes
   never conflict), citing the source it came from.
2. A single deterministic **curator** compiles those records into a small, tiered **retrieval
   surface** — an L1 index, per-service L2 cards, and cross-cutting L3 traces.
3. Agents **query** that surface over MCP to answer questions without re-reading source, and
   **write back** what they learn in a single call — so the corpus compounds with use.
