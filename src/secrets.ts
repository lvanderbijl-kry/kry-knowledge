// KRY_SECRETS bootstrap — resolve SSM-backed secrets into process.env at startup.
//
// Mechanism note: in the deployed environment this function is DEFENSIVE and
// normally a no-op. The Kry `public_service` terraform module wires the corpus
// git-token as a *native ECS task-definition secret* (`secrets = [{name,
// valueFrom}]` in terraform/service/main.tf) — the ECS agent fetches it from SSM
// using the task's *execution role* and injects the value straight into the
// container as `GIT_TOKEN`, so `KRY_SECRETS` is unset at runtime and this code
// path never runs. release-monitor uses the identical shape.
//
// We still ship this resolver — mirroring release-monitor — for the Krystals/JVM
// `KRY_SECRETS` convention (space-separated `NAME=SSM_ARN` pairs) in case a
// deployment surfaces secrets that way instead. If `KRY_SECRETS` is ever set,
// note the resolver runs under the *task role*, which would then also need an
// `ssm:GetParameter` grant (the execution-role grant only covers native ECS
// injection).
//
// We fetch one parameter per `GetParameter` call and assign the value under the
// locally-parsed name — matching the reference exactly. This deliberately avoids
// the batch `GetParameters` API, whose response echoes the parameter *name/path*
// (not the requested ARN) in `Parameter.Name`, which makes matching results back
// to env-var names error-prone when the input carries full ARNs.

import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";

/** A parsed `NAME=arn` pair from KRY_SECRETS. */
interface SecretRef {
  readonly name: string;
  readonly arn: string;
}

/** The subset of SSMClient we depend on — injectable so tests need no live AWS. */
export interface SsmParameterFetcher {
  send(command: GetParameterCommand): Promise<{ Parameter?: { Value?: string } }>;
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
    const name = pair.slice(0, eq);
    const arn = pair.slice(eq + 1);
    // An empty right-hand side would call GetParameter with an empty Name — a
    // guaranteed failure that only obscures the real config problem. Skip it,
    // logging the env-var name (never any value).
    if (!arn) {
      console.error(`[secrets] ignoring KRY_SECRETS entry with empty ARN: ${name}`);
      continue;
    }
    refs.push({ name, arn });
  }
  return refs;
}

export interface LoadSecretsOptions {
  /** Injectable SSM client for tests; defaults to a real client for AWS_REGION. */
  readonly client?: SsmParameterFetcher;
}

/**
 * Resolve every secret named in `KRY_SECRETS` from SSM Parameter Store and set it
 * on `process.env` under its declared name. A no-op when `KRY_SECRETS` is unset
 * (the normal deployed case — see the module note — and local dev / tests, which
 * supply env directly). Existing `process.env` values are overwritten so the SSM
 * value always wins.
 *
 * Never logs a secret's value; on a per-parameter failure it logs the *name* only
 * and continues, so one bad secret doesn't sink the whole boot. A required secret
 * that fails to resolve surfaces later as a clear `requireEnv()` error.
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

  // One GetParameter call per ref, assigning under the locally-parsed name — so the
  // env var is set regardless of what `Parameter.Name` echoes back. Runs in parallel.
  await Promise.all(
    refs.map(async (ref) => {
      try {
        const result = await client.send(
          new GetParameterCommand({ Name: ref.arn, WithDecryption: true }),
        );
        const value = result.Parameter?.Value;
        if (value !== undefined) process.env[ref.name] = value;
        else console.error(`[secrets] SSM parameter has no value: ${ref.name}`);
      } catch (err) {
        // Log the affected env-var name only (never the value) and continue.
        console.error(`[secrets] failed to load SSM parameter ${ref.name}:`, err);
      }
    }),
  );
}
