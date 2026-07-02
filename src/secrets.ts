// KRY_SECRETS bootstrap — resolve SSM-backed secrets into process.env at startup.
//
// The Kry ECS module does not use native ECS `secrets`; instead it injects a
// single `KRY_SECRETS` env var holding space-separated `NAME=SSM_ARN` pairs. This
// is a Krystals/JVM convention (the JVM resolves it at startup). We replicate it
// for Node.js — exactly as release-monitor does — so `loadConfig()` and any
// `requireEnv()` afterwards see the real values.
//
// We use the batch `GetParameters` API (a single call per chunk) rather than one
// `GetParameter` per secret: it matches the `ssm:GetParameters` IAM action the
// service's execution role is granted, and needs fewer round-trips on boot.

import { SSMClient, GetParametersCommand } from "@aws-sdk/client-ssm";

/** `GetParameters` accepts at most 10 names per request. */
const SSM_BATCH_LIMIT = 10;

/** A parsed `NAME=arn` pair from KRY_SECRETS. */
interface SecretRef {
  readonly name: string;
  readonly arn: string;
}

/** The subset of SSMClient we depend on — injectable so tests need no live AWS. */
export interface SsmParameterFetcher {
  send(command: GetParametersCommand): Promise<{
    Parameters?: Array<{ Name?: string; Value?: string }>;
    InvalidParameters?: string[];
  }>;
}

/** Split KRY_SECRETS into `NAME=arn` pairs, ignoring blanks and malformed entries. */
function parseSecretRefs(raw: string): SecretRef[] {
  const refs: SecretRef[] = [];
  for (const pair of raw.trim().split(/\s+/)) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    // A pair with no '=' (or an empty name) can't map to an env var — skip it.
    if (eq <= 0) {
      console.error(`[secrets] ignoring malformed KRY_SECRETS entry: ${pair}`);
      continue;
    }
    refs.push({ name: pair.slice(0, eq), arn: pair.slice(eq + 1) });
  }
  return refs;
}

/** Split an array into consecutive chunks of at most `size`. */
function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export interface LoadSecretsOptions {
  /** Injectable SSM client for tests; defaults to a real client for AWS_REGION. */
  readonly client?: SsmParameterFetcher;
}

/**
 * Resolve every secret named in `KRY_SECRETS` from SSM Parameter Store and set it
 * on `process.env` under its declared name. A no-op when `KRY_SECRETS` is unset
 * (local dev / tests supply env directly). Existing `process.env` values are
 * overwritten so the SSM value always wins.
 *
 * Never logs a secret's value; on a per-parameter failure it logs the *name* only
 * and continues, so one bad secret doesn't sink the whole boot.
 */
export async function loadKrySecrets(opts: LoadSecretsOptions = {}): Promise<void> {
  const raw = process.env["KRY_SECRETS"];
  if (!raw) return;

  const refs = parseSecretRefs(raw);
  if (refs.length === 0) return;

  const region = process.env["AWS_REGION"] ?? "eu-west-1";
  // The real SSMClient.send is heavily overloaded; narrow it to the one shape we use.
  const client: SsmParameterFetcher =
    opts.client ?? (new SSMClient({ region }) as unknown as SsmParameterFetcher);
  const byArn = new Map(refs.map((r) => [r.arn, r.name]));

  for (const batch of chunk(refs, SSM_BATCH_LIMIT)) {
    const names = batch.map((r) => r.arn);
    try {
      const result = await client.send(
        new GetParametersCommand({ Names: names, WithDecryption: true }),
      );
      for (const param of result.Parameters ?? []) {
        const envName = param.Name ? byArn.get(param.Name) : undefined;
        if (envName && param.Value !== undefined) process.env[envName] = param.Value;
      }
      for (const invalid of result.InvalidParameters ?? []) {
        console.error(`[secrets] SSM parameter not found: ${byArn.get(invalid) ?? "<unknown>"}`);
      }
    } catch (err) {
      // Log the affected env-var names (never the ARNs' values) and continue;
      // a missing required secret surfaces later as a clear requireEnv() error.
      const affected = batch.map((r) => r.name).join(", ");
      console.error(`[secrets] failed to load SSM parameters (${affected}):`, err);
    }
  }
}
