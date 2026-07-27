# kry-knowledge

This is the **corpus repository** for the [kry-knowledge-service](https://github.com/webbhalsa/kry-knowledge-service).

## Purpose

This repository stores **synthesised research** about Kry codebases in markdown files with YAML frontmatter. Each file represents a discrete claim, concept, or technique that our LLMs have discovered and documented.

The knowledge-service serves this corpus through:
- **MCP tools** for agent-native retrieval
- **REST API** for programmatic access
- **Web UI** for browsing (behind OIDC)

## Structure

```
corpus/              # Research records (one file per claim)
  {concept}/
    {record-id}.md   # Markdown file with YAML frontmatter
generators/          # Scripts to rebuild indexes and views
manifest.yaml        # Auto-generated index of all records
```

## Format

Each record has YAML frontmatter at the top:

```yaml
---
id: <ulid>
title: User ↔ Patient link & the M:N migration
summary: How patients link to user accounts
tier: 2              # 1=map, 2=synthesis, 3=raw
trust: proposed      # proposed | canonical
repos: [kry-user, kry-meeting]
concepts: [patient-user-link]
capabilities: [access-control]
citations:
  - ref: "kry-user/src/.../SelectPatientQuery.java:142"
    snapshot_sha: "ab12..."
    captured: 2026-07-02
author: agent
created: 2026-07-02
last_verified: 2026-07-02
---
```

## Usage

**For agents:** Use the MCP `knowledge_search` tool to query the corpus.

**For humans:** Visit `https://knowledge.platform.kry.pet` (requires Kry SSO).

## Maintenance

- **Read-only** for most users via the service API
- **Writes** go through the knowledge-service, which commits back to this repo
- **Versioned** - every change is a git commit with full history

## Related

- [kry-knowledge-service](https://github.com/webbhalsa/kry-knowledge-service) - The API service
- [Kry Engineering](https://github.com/webbhalsa) - Main org
