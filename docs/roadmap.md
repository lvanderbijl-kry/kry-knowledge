# Roadmap & status

The build is an ordered set of chunks with backward-only dependencies. This page is a snapshot;
epic **#1** is the live source of truth. **Nothing is in production yet** — completed chunks are
approved / PR-ready on feature branches, not necessarily merged to `main`.

## Phases (the shape of the work)

| Phase | Goal | Acceptance |
|-------|------|-----------|
| **0 — Scaffolding & infra** | Standalone repo + corpus repo; terraform `shared/` + `service/`; hello-world deploy | `GET /_health` 200 through the ALB; OIDC prompts on web root; token-bypass path reachable with bearer token |
| **1 — Corpus format + search (local)** | Schema, controlled vocab, generators, SQLite FTS — as a local CLI; seed **both** reference corpora | Broad + narrow + reverse + cross-domain queries resolve to the right pages. **Go/no-go on retrieval quality.** |
| **2 — Read path in the service** | Boot (SSM → clone → index); `knowledge_search` / `knowledge_get` / reverse lookups over MCP + REST + read-only UI | An agent answers a broad and a narrow question end-to-end via MCP, reading no source |
| **3 — Write path (multi-user)** | `knowledge_write`: validate → snapshot → dedup → recompile → commit+push; attribution; promotion path | Two concurrent writes from different agents both land with no conflict; a near-dup returns a merge suggestion |
| **4 — Freshness + adoption** | Citation drift checker; `kry-knowledge-service-client` skill + `kry-research` agent (epic #47); web UI + usage telemetry | Editing a cited line flips a claim to "needs reverification"; telemetry shows real read + write-back traffic |

> The go/no-go (Phase 1 / chunk C7) returned **GO**: plain FTS over 42 seed records resolved 12/12
> broad/narrow/reverse/cross-domain questions with **no LLM** in the query path.

## Chunk status

| Chunk | Issue | Wave | Status |
|-------|-------|------|--------|
| C1 — Repo scaffolding & health server | #2 | 0 | ✅ approved |
| C2 — Terraform shared + Dave CI/CD | #3 | 0 | ✅ approved |
| C3 — Terraform service (ECS + ALB OIDC + token-bypass) + first deploy | #4 | 0 | ✅ approved |
| C4 — Corpus frontmatter schema & controlled vocabulary | #5 | 1 | ✅ approved |
| C5 — Record store, generators & aggregate views | #6 | 1 | ✅ approved |
| C6 — SQLite FTS index + query + CLI | #7 | 1 | ✅ approved |
| C7 — Seed corpora & retrieval eval (go/no-go) | #8 | 1 | ✅ approved — **GO** |
| C15 — Schema revision: record `kind` axis + opaque author | #25 | 1 | ✅ approved |
| C16 — Supersede-aware + trust-ranked retrieval | #26 | 1 | ✅ approved |
| C8 — Service read-path boot (SSM + git clone + index) | #9 | 2 | ✅ approved |
| C17 — Structural curator: compiled L1/L2/L3 pages + TTL | #27 | 2 | ✅ approved |
| C9 — MCP + REST read API | #10 | 3 | ✅ approved |
| C10 — Write path: `knowledge_write` + commit/push | #11 | 3 | ⏳ planned |
| C11 — Dedup → supersede/merge candidates | #12 | 3 | ⏳ planned |
| C19 — PII CI linter (corpus-repo backstop) | #28 | 3 | ⏳ planned |
| C12 — Citation freshness (optional; TTL is primary) | #13 | 4 | ⏳ planned |
| C13 — Read-only web UI + usage telemetry | #14 | 4 | ⏳ planned |
| C14 — ~~`kry-code-research` skill~~ superseded by epic #47's `kry-knowledge-service-client` skill + `kry-research` agent | #15 → #47 | 4 | ✅ superseded |
| C18 — `curate-knowledge` skill (LLM prose curator) | #29 | — | 🔒 **deferred, evidence-gated** |

## Deferred / gated work

- **C18 — LLM prose curator (`curate-knowledge`).** The judgement-heavy curator that would rewrite
  prose and **act** on the structural curator's split flags (see
  [retrieval-and-tiers.md](./retrieval-and-tiers.md)). Built **only if** plain FTS + the deterministic
  curator demonstrably degrade at scale or contradiction volume grows. Deterministic-first is the
  stance; the LLM curator is the escalation, not the default.
- **Citation-freshness (C12)** — de-prioritised precision upgrade; TTL is the primary staleness signal.
- **Embeddings** — added **only if** FTS + curated aliases demonstrably miss functional paraphrases.

## Open decisions (from the epic)

1. **Corpus governance** — who reviews `proposed → canonical`, and how light that gate stays.
2. **Staging first?** — stand up a `staging` workspace before `production`, or go straight to prod.
3. **Single-writer vs EFS scale-out** — `desired_count = 1` is the accepted initial constraint; the
   EFS-mounted shared working copy is the documented scale path, not built now.

## Relationship to Maxime's `system-knowledge` (claude-skills PR #35)

Left as-is. His L2/L3 cards are treated as candidate **seed data** for the future `curate-knowledge`
skill to import — not a convergence effort.
