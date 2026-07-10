# Kry Knowledge Service — Build Plan

> **Status:** proposal / plan. Nothing here is deployed yet.
> **Decisions locked:** (1) **standalone repo** `webbhalsa/kry-knowledge-service` (local
> `~/kry/code/kry-knowledge-service/`) — a 1:1 clone of the release-monitor deployment setup, *not* a
> kry-tools subfolder. (2) Phase 1 seeds **both** `children-research` **and**
> `kry-test-data-generator/knowledge`.
> Provisional names: service `knowledge-service`, corpus repo `webbhalsa/kry-knowledge`.

## 1. What we're building and why

A shared, multi-user service that **stores and retrieves the research our LLMs synthesise about our
codebase**, so that work is reused across the org instead of re-run by every colleague on the same
repos. The expensive, reusable artifact is *synthesised prose with citations* — glossaries,
data-model ground truth, "naming-inversion" tables, per-service capability maps, cross-cutting
concern write-ups (the `kry-user/docs/children-research` and `kry-test-data-generator/knowledge`
corpora are the reference examples).

The consumer is an **LLM agent** (the Claude Code fleet), so the service is designed for
*agent-native retrieval*: it returns a small, high-signal set of pointers + summaries and lets the
agent decide what to read, rather than injecting blind top-k chunks. Reads cut the tokens spent
re-reading source; writes capture research as a byproduct so the corpus compounds.

### Success criteria
- An agent in any repo can answer both **broad** ("what does kry-user do?", "where do we have SMS?")
  and **narrow** ("what are symptom ids?", "how does patient↔meeting matching work?") questions from
  the corpus without re-reading source, when the corpus covers the topic.
- Writing back a finding is a **single MCP call** — no branch/commit/PR ceremony for the agent.
- Concurrent writes from many agents never conflict.
- Stale claims are detectable, not silently trusted.

## 2. Design summary (carried over from the design discussion)

- **Source of truth = git-backed markdown** in a dedicated corpus repo (`webbhalsa/kry-knowledge`),
  *separate* from this service's code. Versioned, reviewable, human- and LLM-readable, durable.
- **Append-record write model.** Every contribution is a new markdown file with YAML frontmatter (a
  cited *claim* or a synthesised *doc*). Two agents writing about `kry-user` create two separate
  files → **zero merge conflicts by construction**.
- **Generated artifacts.** From every record's frontmatter, the service (re)generates the tier-1
  indexes (`by-repo`, `by-concept`, `by-capability`, `manifest`) and per-repo / per-concept
  aggregate views. These are derived — never hand-edited.
- **Search index = SQLite FTS5** + a metadata table, rebuilt from the corpus, held in-container
  (derived; ephemeral is fine).
- **Two tier axes:** detail (tier-1 map → tier-2 synthesis → tier-3 raw evidence) and trust
  (`proposed` → `canonical`).
- **Controlled vocabulary.** `concepts` / `capabilities` tags are validated against a glossary at
  write time; `aliases` bridge messy phrasing ("patient modelling" → `patient-user-link`).
- **Citation freshness.** Each cited `repo/path:line` stores a snapshot/hash at write time; a checker
  re-resolves against current code and flags drift.

### Frontmatter schema (per record)
```yaml
---
id: <ulid>                       # stable, assigned by the service
title: User ↔ Patient link & the M:N migration
summary: How patients link to user accounts; the read-side 1:1 assumption and where it breaks.
tier: 2                          # 1 map | 2 synthesis | 3 raw
trust: proposed                  # proposed | canonical
repos: [kry-user, kry-meeting]   # axis: repo-scoped questions
concepts: [patient-user-link, self-patient]   # controlled vocab (glossary slugs)
capabilities: [access-control]   # controlled vocab (functional)
aliases: [child m:n, users_patients, two parents one child]
citations:
  - {ref: "kry-user/.../SelectPatientQuery.java:142", snapshot_sha: "ab12…", captured: 2026-07-02}
author: leander.vanderbijl@kry.se   # or agent id
created: 2026-07-02
last_verified: 2026-07-02
supersedes: <id?>
---
<cited prose>
```

## 3. How this maps onto the release-monitor pattern

We reuse release-monitor's deployment shape and **drop the parts we don't need** (GitHub webhook
ingestion: SQS, Lambda, API Gateway). We add one thing it doesn't have (a git-backed corpus).

| Concern | release-monitor | knowledge-service |
|---|---|---|
| Runtime | TS/Node 22, ESM, Docker (node:22-alpine, **arm64**), `tsc` → `node dist/index.js` | **Same** |
| HTTP | `node:http` server on **:8080**, ALB strips prefix | **Same** + MCP transport |
| AWS env | **platform-tools `587325730642`**, eu-west-1, `dave-cluster`; build role in kry-main `562027994138` | **Same** (per request) |
| ALB | `public_service` module on `backend_platform` ALB; host `releasemonitor.platform.kry.pet` | `public_service`; host `knowledge.platform.kry.pet` |
| Auth | Entra **OIDC** on ALB for humans; lower-priority **token-bypass** rule for machine `/deployment` | **Same**: OIDC for web UI; token-bypass rule for `/mcp` + `/api/*` (fleet agents) |
| Secrets | SSM `/Production/release-monitor/*`, injected via ECS `secrets` block | SSM `/Production/knowledge-service/*` |
| CI/CD | Dave reusable workflows (`dave_build.yml` docker + `dave_deploy.yml`) | **Identical** — standalone repo, root workflows (see §7) |
| Terraform | `shared/` (cicd_dave + gha-run-terraform) + `service/` (public_service, DynamoDB, SQS) | `shared/` + `service/` (public_service, **no SQS/Lambda**; small optional DynamoDB) |
| TF backend | S3 `terraform-services.kry.pet`, workspace prefix `release-monitor` | Same bucket, prefix `knowledge-service` |
| Modules | `terraform-modules//{environment,public_service,sqs,cicd_dave,gha-run-terraform,alb_next_priority}@v1` | `//{environment,public_service,cicd_dave,gha-run-terraform,alb_next_priority}@v1` |
| **Persistence** | **DynamoDB** (PAY_PER_REQUEST) | **git-backed markdown corpus** + in-container SQLite (see §4) |

## 4. Storage on ECS — the one real deviation

ECS Fargate has an ephemeral filesystem, but our source of truth is a git repo. Approach:

1. **Boot:** clone `webbhalsa/kry-knowledge` into the container; build the SQLite FTS index from it.
2. **Read:** serve from the in-memory/in-container index + files.
3. **Write:** write the new record file → regenerate affected views + index → `git commit` → `git push`
   (with **pull-rebase-retry** on a push race).
4. **Durability:** the git remote (+ GitHub history). Losing the container loses nothing.
5. **Concurrency:** run **`desired_count = 1`** initially — a single writer is the simplest correct
   model and avoids two tasks diverging the working tree. Reads are cheap; if read load or boot time
   grows, scale out with an **EFS**-mounted shared working copy (noted as the scale path, not built now).

Requirements this imposes: the runtime image needs **`git`** (`apk add git`), and a **git write
credential** (deploy key or fine-grained PAT) in SSM. Auto-commit cadence: one commit per write,
batched/squashed by a short debounce if write volume spikes.

**Why not DynamoDB like release-monitor?** We deliberately keep git as source of truth for
versioning, human review, readable diffs, and durability — the properties the whole design rests on.
DynamoDB is retained only (optionally) for *ephemeral operational data*: usage telemetry and a write
lock. If we later decide the git dependency is too heavy operationally, the record model ports to
DynamoDB cleanly — but that abandons review/versioning, so it's a fallback, not the plan.

## 5. Service internals (TypeScript, mirrors release-monitor's layout)

```
knowledge-service/
├── Dockerfile                      # node:22-alpine, arm64, + git
├── package.json / tsconfig.json
├── src/
│   ├── index.ts                    # boot: fetch secrets (SSM), clone corpus, build index, start server
│   ├── config/app.ts               # env + required-var validation (release-monitor style)
│   ├── corpus/
│   │   ├── GitCorpus.ts            # clone / commit / push / pull-rebase-retry
│   │   ├── RecordStore.ts          # read/append records, assign ids
│   │   ├── schema.ts               # zod frontmatter schema + controlled-vocab validation
│   │   ├── Vocabulary.ts           # glossary of concept/capability slugs + aliases
│   │   ├── generators.ts           # regenerate manifest + by-repo/by-concept/by-capability + views
│   │   └── dedup.ts                # near-duplicate detection at write time
│   ├── search/
│   │   ├── SqliteIndex.ts          # FTS5 + metadata table; build + incremental update
│   │   └── query.ts                # search → tier-1 slice (pointers + summaries)
│   ├── freshness/
│   │   └── CitationChecker.ts      # re-resolve citations vs current code, flag drift
│   ├── mcp/
│   │   └── server.ts               # MCP streamable-HTTP transport + tool defs
│   ├── web/
│   │   └── server.ts               # node:http; REST + read-only human UI; OIDC email via x-amzn-oidc-data
│   └── telemetry/usage.ts          # log query→hit for measuring token savings
└── terraform/ { shared/, service/ }
```

### MCP tools (the agent-facing API)
| Tool | Purpose |
|---|---|
| `knowledge_search(query, {repos?, concepts?, capabilities?, tier?, trust?})` | Returns the tier-1 slice: matching manifest lines + FTS hits + relevant index entries. **Pointers + summaries, not full docs.** |
| `knowledge_get(id \| path)` | Full content of one record/view. |
| `knowledge_by_repo(repo)` / `knowledge_by_concept(slug)` | Reverse-index lookups ("what does kry-meeting do", "what repos use care facilities"). |
| `knowledge_write({title, body, repos, concepts, capabilities, citations, tier})` | Append a record: validate frontmatter + vocab, snapshot citations, dedup check, regenerate, commit+push. Returns id + any dedup/merge suggestion. |
| `knowledge_check_freshness(id)` | Re-resolve citations; report drift. |

REST equivalents under `/api/*`; read-only browsable UI at `/` (behind OIDC).

## 6. Auth model

- **Humans** → Entra OIDC on the ALB (identical to release-monitor). Email read from
  `x-amzn-oidc-data` for attribution/audit.
- **Fleet agents / headless** → a **token-bypass ALB rule** (higher precedence than the OIDC rule,
  same technique as release-monitor's `/deployment`) matching `/mcp` and `/api/*`, authenticated by a
  **bearer token** the app validates against an SSM secret. This directly addresses the headless/CI
  auth gap we flagged in the design discussion (interactive OIDC can't work for cron/fleet runs).
- Per-write attribution uses the token subject (agents) or OIDC email (humans).

## 7. CI/CD — standalone repo, 1:1 with release-monitor

**Decision locked:** the service is its own repo `webbhalsa/kry-knowledge-service`, so CI/CD is a
direct copy of release-monitor's — no monorepo path-scoping, clean Dave project→repo mapping:

- `.github/workflows/dave_build.yml` — Dave reusable `build.yml`, `buildStrategy: docker`, secrets
  `DAVE_GITHUB_PACKAGES_RO_TOKEN` + `DAVE_API_KEY`.
- `.github/workflows/dave_deploy.yml` — Dave reusable `dave_deploy.yml` on the `deployment` event.
  (Set `skipHealthCheck: true` like release-monitor, since the service sits behind OIDC.)
- Optional `.github/workflows/ci.yml` — typecheck + vitest on PRs (release-monitor keeps one).
- ECR repo `kry/knowledge-service`; terraform `shared/` `repository = "knowledge-service"`,
  `service = "knowledge-service"`.

This is the lowest-friction path and needs no deviation from the reference pattern.

## 8. Environments, secrets, hostnames

- **Environments:** `production` workspace in platform-tools (`587325730642`). Optionally a `staging`
  workspace first (release-monitor also had a Test SSM path in kry-main).
- **SSM `/Production/knowledge-service/*`:** `git-token` (corpus write), `mcp-bearer-token`,
  `entra-client-secret`. (`anthropic-api-key` only if we later add server-side synthesis/embeddings —
  not in the initial build.)
- **Hostname:** `knowledge.platform.kry.pet` (OIDC) + the token-bypass rule on the same host.
- **Corpus repo:** create `webbhalsa/kry-knowledge` with a service deploy key/PAT for push.

## 9. Phased build plan

Each phase is independently shippable and has an acceptance check.

### Phase 0 — Scaffolding & infra skeleton
- Create the standalone repo `webbhalsa/kry-knowledge-service` (local `~/kry/code/kry-knowledge-service/`):
  package.json, tsconfig, Dockerfile with git, vitest, `/_health`, root Dave workflows.
- Create the `webbhalsa/kry-knowledge` corpus repo (empty structure + README + vocabulary stub).
- Terraform `shared/` (cicd_dave → ECR + Dave project; gha-run-terraform) and `service/`
  (public_service ECS + OIDC rule + token-bypass rule; SSM read IAM). Deploy a hello-world.
- **Accept:** `GET /_health` returns 200 through the ALB; OIDC prompts for the web root; the
  token-bypass path is reachable with the bearer token.

### Phase 1 — Corpus format + generators + search (local, no service)
- Implement the frontmatter schema (zod), controlled vocabulary, record/view/index generators, and
  the SQLite FTS index — all runnable as a local CLI.
- **Seed by importing both corpora**: retrofit frontmatter onto `children-research` (~30 docs) **and**
  `kry-test-data-generator/knowledge` (per-service/db/pattern files); generate the reverse indexes;
  build the index. This forces the vocabulary + retrieval to work across two distinct domains from
  day one (single-subject deep-dive + broad per-service knowledge).
- **Accept:** fire the example question classes at the CLI; broad + narrow + reverse-lookup +
  cross-domain queries resolve to the right tier-2 docs. This is the go/no-go on retrieval quality
  *before* any service.

### Phase 2 — Read path in the service
- Boot: SSM secrets → clone corpus → build index. Expose `knowledge_search` / `knowledge_get` /
  reverse lookups over **MCP** + REST + a minimal read-only web UI.
- Register the MCP endpoint with a pilot set of fleet agents.
- **Accept:** an agent answers a broad and a narrow question end-to-end via MCP, reading no source.

### Phase 3 — Write path (multi-user)
- `knowledge_write`: validate → snapshot citations → dedup → regenerate → commit + push
  (pull-rebase-retry). Attribution. `proposed` trust on new agent writes; canonical-promotion path
  (automated checks + lightweight async human skim).
- **Accept:** two concurrent writes from different agents both land with no conflict; a near-duplicate
  write returns a merge suggestion.

### Phase 4 — Freshness checker
- Citation snapshotting + drift detection; a scheduled scan; stale claims flagged in search results
  and the web UI. (Run first against the seeded corpus to measure real drift.)
- **Accept:** editing a cited line in a source repo flips the claim to "needs reverification".

### Phase 5 — Adoption & measurement
- A two-tier consumer front door, split along cheap-in-context vs heavy-isolated:
  - **`kry-knowledge-service-client`** — a thin skill (in-context): unified read+write over the
    service; canonical owner of the record schema, hit ranking, citation format, and the scope/PII
    write gate. Always emits a provenance/degradation banner.
  - **`kry-research`** — a subagent (isolated context): general investigator over 5 internal sources
    (KB first, then GitHub code search, local repos, Datadog, MySQL test envs), embedding the client's
    read/write guidance and doing its own KB write-back. It's a leaf — it *recommends* but never
    spawns handoffs to its siblings `kry-migration-research` (the Vert.x→Spring migration analyst) and
    `deep-research` (generic web research).
- Usage telemetry (query→hit rate, coverage) to quantify token savings. Add embeddings **only if**
  FTS + curated aliases demonstrably miss functional paraphrases.
- **Accept:** telemetry shows real read traffic and write-back; a before/after token-cost comparison
  on a representative research task.

## 10. Risks & open decisions

*Resolved:* repo location = **standalone** (§1/§7); seed scope = **both corpora** (§9 Phase 1).

Remaining:
1. **`desired_count = 1` writer** — accepted initial constraint; EFS scale-out path noted. Fine unless
   read load is high on day one.
2. **git-as-source-of-truth on ECS** — adds `git` + a push credential + clone-on-boot. Reconfirmed as
   worth it for versioning/review; DynamoDB is the fallback.
3. **Corpus repo governance** — who reviews `proposed → canonical`, and how light that gate is.
4. **Staging workspace** — stand up a `staging` env first (as release-monitor did with a Test SSM
   path), or go straight to `production`.

## 11. Explicitly out of scope (vs release-monitor)
No SQS, no Lambda, no API Gateway, no GitHub webhook ingestion — this service is pull/MCP-driven, not
event-driven. No Teams/OpsGenie integration.
```
