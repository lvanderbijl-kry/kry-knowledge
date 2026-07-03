// Runtime configuration for the knowledge service.
//
// Mirrors the release-monitor `requireEnv()` style: `requireEnv()` fails fast on
// a missing/empty required variable, while optional values fall back to sane
// defaults. Secrets (the corpus `git-token`, MCP bearer token, …) reach the
// process as env vars via the KRY_SECRETS → SSM bootstrap in `secrets.ts`, which
// runs before `loadConfig()` so the values are already present here.

import os from "node:os";
import path from "node:path";

/** Where the corpus lives and how to reach it (see docs/PLAN.md §4). */
export interface CorpusConfig {
  /** Git URL of the corpus repo, cloned on boot. Overridable via CORPUS_REPO_URL. */
  readonly repoUrl: string;
  /** Local checkout path for the clone. Overridable via CORPUS_DIR. */
  readonly dir: string;
  /**
   * Git credential for cloning the (private) corpus repo. Populated from the
   * `git-token` SSM secret — surfaced as the GIT_TOKEN env var by the KRY_SECRETS
   * bootstrap. Undefined for a public/local corpus (e.g. a `file://` repo in tests).
   */
  readonly token?: string;
}

export interface AppConfig {
  /** HTTP listen port. Defaults to 8080, overridable via PORT. */
  readonly port: number;
  /** Git SHA baked in at build time via the COMMIT_HASH env var. */
  readonly commitHash: string;
  /** Corpus repo + local checkout the read path is built from. */
  readonly corpus: CorpusConfig;
  /**
   * Bearer token the machine-facing `/mcp` and `/api/*` routes validate against
   * (docs/PLAN.md §6). Populated from the `mcp-bearer-token` SSM secret, surfaced
   * as MCP_BEARER_TOKEN by the KRY_SECRETS bootstrap. Undefined when unset — the
   * auth check fails **closed** in that case (no token can be presented that
   * matches nothing), so the read API is never exposed unauthenticated by accident.
   */
  readonly mcpBearerToken?: string;
  /**
   * Cap (bytes) on a machine-facing request body — tool calls are tiny, so
   * anything larger is treated as abuse and rejected 413. Defaults to
   * {@link DEFAULT_MAX_BODY_BYTES} (1 MiB), overridable via MAX_BODY_BYTES.
   */
  readonly maxBodyBytes: number;
}

/** Default cap on a machine-facing request body (1 MiB). */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

/** Return the value of a required env var, throwing if it is missing or empty. */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

/** Return the value of an optional env var, or `fallback` if unset/empty. */
export function optionalEnv(name: string, fallback: string): string {
  const value = process.env[name];
  return value && value.length > 0 ? value : fallback;
}

/** Build the application config from the current process environment. */
export function loadConfig(): AppConfig {
  const rawPort = process.env["PORT"];
  const port = rawPort ? Number(rawPort) : 8080;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${rawPort}`);
  }

  const rawMaxBody = process.env["MAX_BODY_BYTES"];
  const maxBodyBytes = rawMaxBody ? Number(rawMaxBody) : DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new Error(`Invalid MAX_BODY_BYTES: ${rawMaxBody}`);
  }

  return {
    port,
    commitHash: optionalEnv("COMMIT_HASH", "unknown"),
    corpus: {
      repoUrl: optionalEnv("CORPUS_REPO_URL", "https://github.com/webbhalsa/kry-knowledge.git"),
      dir: optionalEnv("CORPUS_DIR", path.join(os.tmpdir(), "kry-knowledge-corpus")),
      // Empty/unset → undefined, so a public/local corpus clones without auth.
      token: process.env["GIT_TOKEN"] || undefined,
    },
    // Empty/unset → undefined; the auth check treats that as "fail closed".
    mcpBearerToken: process.env["MCP_BEARER_TOKEN"] || undefined,
    maxBodyBytes,
  };
}
