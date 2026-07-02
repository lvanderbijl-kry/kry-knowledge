// Runtime configuration for the knowledge service.
//
// Mirrors the release-monitor `requireEnv()` style: `requireEnv()` fails fast on
// a missing/empty required variable, while optional values fall back to sane
// defaults. The skeleton has no mandatory secrets yet — `requireEnv()` is
// exported here so later work (corpus git token, MCP bearer token, …) can adopt
// the same validation without reinventing it.

export interface AppConfig {
  /** HTTP listen port. Defaults to 8080, overridable via PORT. */
  readonly port: number;
  /** Git SHA baked in at build time via the COMMIT_HASH env var. */
  readonly commitHash: string;
}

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

  return {
    port,
    commitHash: optionalEnv("COMMIT_HASH", "unknown"),
  };
}
