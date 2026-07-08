# Data model — the record

A **record** is one contribution to the evidence log: a single markdown file with YAML frontmatter and
cited prose. Records are the source of truth; everything else ([the pages](./retrieval-and-tiers.md))
is compiled from them. This page describes the record; the [lifecycle](./lifecycle.md) doc describes
how records are created and retired.

## Frontmatter schema

```yaml
---
id: <ulid>                       # stable, assigned by the service (not the author)
title: User ↔ Patient link & the M:N migration
summary: How patients link to user accounts; the read-side 1:1 assumption and where it breaks.
kind: synthesis                  # synthesis | evidence   (the author-set DETAIL axis)
trust: proposed                  # proposed | canonical   (the TRUST axis)
repos: [kry-user, kry-meeting]   # scope — drives page altitude (see below)
concepts: [patient-user-link, self-patient]   # controlled vocab (glossary slugs)
capabilities: [access-control]   # controlled vocab (functional slugs)
aliases: [child m:n, users_patients, two parents one child]
citations:
  - {ref: "kry-user/.../SelectPatientQuery.java:142", snapshot_sha: "ab12…", captured: 2026-07-02}
author: agent:7f3c…              # OPAQUE id (agent id / opaque user id) — never an email
created: 2026-07-02
last_verified: 2026-07-02
supersedes: <id?>                # id of a record this one replaces (optional)
---
<cited prose>
```

## The two axes (don't confuse them)

There are **two independent axes**, and keeping them separate is the core schema decision (issue #25 —
it replaced the old, conflated `tier: 1|2|3` field):

| Axis | Field | Set by | Values | Meaning |
|------|-------|--------|--------|---------|
| **Detail** | `kind` | the **author** | `synthesis` \| `evidence` | Is this a digested claim, or raw supporting evidence? |
| **Trust** | `trust` | the system / promotion | `proposed` \| `canonical` | How much do we vouch for it? |
| **Altitude** | *(none)* | the **curator** | L1 / L2 / L3 | *Not a record field* — assigned when compiling pages, from `repos` scope. See [retrieval-and-tiers.md](./retrieval-and-tiers.md). |

The key subtlety: **altitude is not stored on the record.** A writer never picks "this is an L2 fact."
The curator derives altitude from `repos` scope at compile time (1 repo → L2, multi-repo → L3).

## Field notes

- **`id`** — a ULID assigned by the service, so records are stably addressable and orderable.
- **`kind: synthesis | evidence`** — the author's declaration of detail level. `synthesis` is a
  digested, reusable claim; `evidence` is raw supporting material. Invalid/unknown `kind` is rejected.
- **`trust: proposed | canonical`** — new agent writes land as `proposed`; a light promotion path
  (automated checks + a lightweight human skim) moves the good ones to `canonical`. Trust **boosts
  retrieval ranking** but is not an absolute sort key (see [retrieval-and-tiers.md](./retrieval-and-tiers.md)).
- **`repos`** — the scope of the claim; the single most important field for retrieval, because it
  both answers "by service" queries *and* determines page altitude.
- **`concepts` / `capabilities`** — tags validated against a **controlled vocabulary** at write time.
  `concepts` are domain slugs (e.g. `patient-user-link`); `capabilities` are functional slugs (e.g.
  `access-control`). Rejecting free-text tags is what keeps retrieval coherent.
- **`aliases`** — bridges messy real-world phrasing to the canonical slug ("child m:n",
  `users_patients` → `patient-user-link`), so a search that uses the "wrong" words still hits.
- **`citations`** — each cited `repo/path:line` stores a `snapshot_sha` + capture date at write time.
  This is what makes **freshness** checkable: re-resolve against current code and flag drift (optional
  precision upgrade; TTL is the primary staleness mechanism — see [retrieval-and-tiers.md](./retrieval-and-tiers.md)).
- **`author`** — an **opaque id** (agent id or opaque user id), assigned by the service. It is
  **never an email**; email-shaped values are rejected/overwritten. This is a deliberate **PII-safe by
  construction** choice — the corpus is git-committed and world-readable to the fleet.
- **`supersedes`** — the id of an older record this one replaces. This is how the append-only log
  handles correction and removal without ever deleting (see [lifecycle.md](./lifecycle.md)).

## Controlled vocabulary

- `concepts` and `capabilities` are validated against a **glossary of slugs** at write time — a write
  with an unknown slug is rejected (or must add the slug deliberately).
- `aliases` map free phrasing onto those slugs.
- This is what lets both **broad** ("what does kry-user do?") and **narrow** ("what are symptom ids?")
  questions resolve reliably, across two very different seed corpora, *without* an LLM in the query
  path — proven by the C7 go/no-go eval (12/12 questions resolved by plain FTS over 42 seed records).

## PII stance

- **Opaque authors by construction** (above).
- **Write-time regex** rejects email/phone shapes in content.
- **Corpus-repo CI linter** as a backstop (issue #28) — see below.
- No name-NER — only dev names could appear and the urgency is low.

### PII CI linter (corpus-repo backstop)

`npm run lint:pii` (`src/lint/piiLint.ts`) re-scans **every committed record** for
email addresses and phone numbers, catching anything that bypasses the write-time
gate — a hand-edited direct commit, a record the curator emitted, or imported seed
data. It reuses `detectPii` from the write path, so a record CI rejects is exactly
one the write path would have rejected.

- **What it scans:** the record `body` and the human-authored frontmatter fields
  `title`, `summary`, `aliases`, `author`, and each citation `ref`. Scanning
  `author` enforces the opaque-author rule; scanning citation `ref`s enforces "no
  author handles in citations". Machine fields (`id`, `snapshot_sha`, dates,
  `supersedes`) and controlled-vocab slugs (`repos`/`concepts`/`capabilities`) are
  deliberately not scanned — they can't carry free-form PII, and a git `snapshot_sha`
  could otherwise trip the phone-number heuristic and fail a clean corpus.
- **Reporting is PII-safe:** a failure names the offending **file + field + kind**
  (`email` / `phone-number`), never the matched value, so a CI log can't leak what
  it caught. Exit code `0` = clean, `1` = PII found, `2` = misuse.
- **Remediating a flagged record:** open the named file, remove the email/phone from
  the named field (opaque author ids only; no contact details in prose or citations),
  and re-commit. Run `npm run lint:pii -- <corpus-dir>` locally to confirm it's clean
  (the `--` forwards the path to the script; without it `npm run` drops the argument).
- **Wiring into the corpus repo's CI** (follow-up, not this service): add a step that
  runs the linter against the corpus checkout root. There is no published `bin`, so
  invoke the entrypoint directly — after `npm run build`, run
  `node dist/lint/piiLint.js <corpus-dir>`, or without a build step
  `npx tsx src/lint/piiLint.ts <corpus-dir>` (or a vendored copy of `piiLint.ts`).
  Gate merges on it. The linter defaults to `$KB_CORPUS` or the current directory.
