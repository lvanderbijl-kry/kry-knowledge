# API & auth

The interfaces the service exposes and how callers authenticate. For what the calls *do* end to end,
see [lifecycle.md](./lifecycle.md).

## Consumers

The primary consumer is an **LLM agent** (the Claude Code fleet), via a two-tier front door (epic #47):
the **`kry-knowledge-service-client`** skill — thin, in-context, unified read+write, and the canonical
owner of hit ranking, citation format, and the scope/PII write gate — and the **`kry-research`**
subagent, which embeds the client's guidance and runs in its own isolated context so heavier
investigation never touches the caller. The client **checks the knowledge service first** and, when
coverage is insufficient, escalates to `kry-research`; only `kry-research` runs the full fallback
ladder — **the cheapest authoritative external source by LLM judgement → write back what it learns**
(scope-gated). `kry-research` is a leaf: it sits alongside `kry-migration-research` (the Vert.x→Spring
migration analyst) and the generic `deep-research` skill, and only *recommends* handing off to them —
it never spawns them.

Humans are a secondary consumer via a read-only web UI.

## MCP tools (the agent-facing API)

| Tool | Purpose |
|------|---------|
| `knowledge_search(query, {repos?, concepts?, capabilities?, kind?, trust?})` | Returns the **L1 slice** — matching index rows + FTS hits + relevant pointers, each with a summary. Pointers + summaries, not full docs. |
| `knowledge_get(id \| path)` | Full content of one record or compiled page. |
| `knowledge_by_repo(repo)` | Reverse-index lookup → the L2 service card ("what does `kry-meeting` do?"). |
| `knowledge_by_concept(slug)` | Reverse-index lookup → everything tagged with a concept ("what repos touch care facilities?"). |
| `knowledge_write({title, body, repos, concepts, capabilities, citations, kind})` | Append a record: validate → attribute → snapshot citations → dedup → recompile → commit + push. Returns the new id + any dedup/merge suggestion. |
| `knowledge_check_freshness(id)` | Re-resolve the record's citations against current code; report drift. (Optional; TTL is the primary staleness mechanism.) |

Transport is **MCP streamable-HTTP**. REST equivalents are exposed under `/api/*`; a read-only,
browsable human UI lives at `/`.

## Auth model

Two front doors on the same ALB host (`knowledge.platform.kry.pet`), mirroring release-monitor's
pattern:

| Caller | Mechanism | Notes |
|--------|-----------|-------|
| **Humans** (web UI) | **Entra OIDC** on the ALB | Email read from `x-amzn-oidc-data` for attribution/audit only — it is **not** stored in the corpus |
| **Fleet agents / headless** | **Token-bypass ALB rule** (higher precedence than the OIDC rule) matching `/mcp` + `/api/*`, authenticated by a **bearer token** validated against an SSM secret | Solves the headless/CI auth gap — interactive OIDC can't work for cron/fleet runs |

- **Per-write attribution** uses the token subject (agents) or OIDC email (humans) — but only ever as
  an **opaque author id** in the record. No email or PII lands in the corpus (see
  [data-model.md](./data-model.md)).
- This token-bypass technique is the same one release-monitor uses for its machine `/deployment`
  endpoint.
