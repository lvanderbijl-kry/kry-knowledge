# Deployment & infrastructure

The service is a **1:1 clone of the release-monitor deployment shape**, dropping the parts it doesn't
need (event ingestion) and adding one thing release-monitor lacks (a git-backed corpus). This keeps
the infra on a proven, low-friction path.

## What we reuse from release-monitor, and what changes

| Concern | release-monitor | knowledge-service |
|---------|-----------------|-------------------|
| Runtime | TS/Node 22, ESM, Docker (`node:22-alpine`, **arm64**), `tsc` → `node dist/index.js` | **Same**, **+ `git`** in the image (`apk add git`) |
| HTTP | `node:http` on **:8080**, ALB strips prefix | **Same** + MCP transport |
| AWS account | **platform-tools `587325730642`**, eu-west-1, `dave-cluster`; build role in kry-main `562027994138` | **Same** |
| ALB | `public_service` on `backend_platform` ALB; `releasemonitor.platform.kry.pet` | `public_service`; **`knowledge.platform.kry.pet`** |
| Auth | Entra OIDC for humans + token-bypass rule for machine `/deployment` | **Same** — OIDC for web UI; token-bypass for `/mcp` + `/api/*` (see [api-and-auth.md](./api-and-auth.md)) |
| Secrets | SSM `/Production/release-monitor/*` | SSM **`/Production/knowledge-service/*`** |
| CI/CD | Dave reusable workflows (`dave_build.yml` docker + `dave_deploy.yml`) | **Identical** — standalone repo, root workflows |
| TF backend | S3 `terraform-services.kry.pet`, prefix `release-monitor` | Same bucket, prefix **`knowledge-service`** |
| **Persistence** | **DynamoDB** (PAY_PER_REQUEST) | **git-backed markdown corpus** + in-container SQLite |

## The one real deviation: storage on ECS

ECS Fargate has an ephemeral filesystem, but the source of truth is a git repo. The service therefore:

1. **Boots** by cloning `webbhalsa/kry-knowledge` and building the SQLite FTS index from it.
2. **Reads** from the in-container index + files.
3. **Writes** by appending a record file → recompiling pages + index → `git commit` → `git push`
   (pull-rebase-retry on a push race).
4. **Durability** = the git remote + history; losing the container loses nothing.

This imposes two runtime requirements: **`git` in the image**, and a **git write credential** (deploy
key / fine-grained PAT) in SSM. See [architecture.md](./architecture.md) for the rationale and the
`desired_count = 1` single-writer decision (with the EFS scale-out path noted).

## CI/CD — standalone repo, Dave

The service is its own repo (`webbhalsa/kry-knowledge-service`), so CI/CD is a direct copy of
release-monitor's — no monorepo path-scoping, clean Dave project → repo mapping:

- `.github/workflows/dave_build.yml` — Dave reusable `build.yml`, `buildStrategy: docker`.
- `.github/workflows/dave_deploy.yml` — Dave reusable `dave_deploy.yml` on the `deployment` event
  (`skipHealthCheck: true`, since the service sits behind OIDC).
- Optional `ci.yml` — typecheck + vitest on PRs.
- ECR repo `kry/knowledge-service`; terraform `shared/` `repository = "knowledge-service"`.

## Terraform layout

- **`terraform/shared/`** — `cicd_dave` (ECR + Dave project) + `gha-run-terraform`.
- **`terraform/service/`** — `public_service` (ECS + the OIDC rule + the token-bypass rule) + SSM-read
  IAM. **No SQS / Lambda / API Gateway** — this service is pull/MCP-driven, not event-driven.
- Modules: `terraform-modules//{environment,public_service,cicd_dave,gha-run-terraform,alb_next_priority}@v1`.

## Environments, secrets, hostnames

- **Environment:** `production` workspace in platform-tools (`587325730642`); optionally a `staging`
  workspace first.
- **SSM `/Production/knowledge-service/*`:** `git-token` (corpus write), `mcp-bearer-token`,
  `entra-client-secret`. (`anthropic-api-key` only if server-side synthesis/embeddings are ever added
  — not in the initial build.)
- **Hostname:** `knowledge.platform.kry.pet` (OIDC + the token-bypass rule on the same host).
- **Corpus repo:** `webbhalsa/kry-knowledge`, with a service deploy key / PAT for push.

## Explicitly out of scope (vs release-monitor)

No SQS, no Lambda, no API Gateway, no GitHub webhook ingestion, no Teams/OpsGenie integration — the
service is pull/MCP-driven, not event-driven.
