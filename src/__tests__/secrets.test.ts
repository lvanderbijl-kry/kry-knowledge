// Secrets bootstrap test: KRY_SECRETS (space-separated NAME=arn pairs) resolves
// to process.env via one SSM GetParameter call per ref. Uses an injected fake SSM
// client so no live AWS is touched.
//
// The fake mirrors the real GetParameter response shape: the value is keyed by the
// requested ARN, and the echoed `Parameter.Name` is the parameter *name/path*, NOT
// the ARN — so this guards against re-introducing ARN-vs-Name matching bugs.

import { describe, it, expect, afterEach, vi } from "vitest";
import { GetParameterCommand } from "@aws-sdk/client-ssm";
import { loadKrySecrets, type SsmParameterFetcher } from "../secrets.js";

// Production KRY_SECRETS carries full SSM ARNs on the right of each NAME=… pair.
const GIT_TOKEN_ARN =
  "arn:aws:ssm:eu-west-1:123456789012:parameter/Production/knowledge-service/git-token";
const MCP_TOKEN_ARN =
  "arn:aws:ssm:eu-west-1:123456789012:parameter/Production/knowledge-service/mcp-bearer-token";

/** The parameter name/path AWS echoes back in `Parameter.Name` (never the ARN). */
function pathOf(arn: string): string {
  return arn.slice(arn.indexOf("/parameter") + "/parameter".length);
}

/**
 * A fake SSM keyed by ARN. It returns the value for a known ARN and, like the real
 * API, reports `Parameter.Name` as the name/path — deliberately different from the
 * requested ARN. An unknown ARN throws ParameterNotFound, as SSM does.
 */
function fakeSsm(byArn: Record<string, string>): SsmParameterFetcher & { calls: number } {
  return {
    calls: 0,
    async send(command: GetParameterCommand) {
      this.calls++;
      const arn = command.input.Name as string;
      if (!(arn in byArn)) {
        const err = new Error(`ParameterNotFound: ${arn}`);
        err.name = "ParameterNotFound";
        throw err;
      }
      return { Parameter: { Name: pathOf(arn), Value: byArn[arn] } };
    },
  };
}

const TOUCHED = ["KRY_SECRETS", "GIT_TOKEN", "MCP_BEARER_TOKEN", "AWS_REGION"];

afterEach(() => {
  for (const k of TOUCHED) delete process.env[k];
  vi.restoreAllMocks();
});

describe("loadKrySecrets", () => {
  it("resolves NAME=arn pairs (full ARNs) into process.env", async () => {
    process.env["KRY_SECRETS"] = `GIT_TOKEN=${GIT_TOKEN_ARN} MCP_BEARER_TOKEN=${MCP_TOKEN_ARN}`;
    const ssm = fakeSsm({
      [GIT_TOKEN_ARN]: "ghp_secret",
      [MCP_TOKEN_ARN]: "bearer_secret",
    });

    await loadKrySecrets({ client: ssm });

    // Assigned under the locally-parsed name, even though Parameter.Name is the path.
    expect(process.env["GIT_TOKEN"]).toBe("ghp_secret");
    expect(process.env["MCP_BEARER_TOKEN"]).toBe("bearer_secret");
    // One GetParameter call per ref.
    expect(ssm.calls).toBe(2);
  });

  it("is a no-op when KRY_SECRETS is unset", async () => {
    const ssm = fakeSsm({});
    await loadKrySecrets({ client: ssm });
    expect(ssm.calls).toBe(0);
    expect(process.env["GIT_TOKEN"]).toBeUndefined();
  });

  it("logs and continues when a parameter is missing, without setting it", async () => {
    process.env["KRY_SECRETS"] = `GIT_TOKEN=${GIT_TOKEN_ARN}`;
    const ssm = fakeSsm({}); // ARN not present → throws ParameterNotFound
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await loadKrySecrets({ client: ssm });

    expect(process.env["GIT_TOKEN"]).toBeUndefined();
    expect(errSpy).toHaveBeenCalled();
  });

  it("requests exactly the ARN with decryption, and never the secret value", async () => {
    process.env["KRY_SECRETS"] = `GIT_TOKEN=${GIT_TOKEN_ARN}`;
    const ssm = fakeSsm({ [GIT_TOKEN_ARN]: "ghp_secret" });
    const sendSpy = vi.spyOn(ssm, "send");

    await loadKrySecrets({ client: ssm });

    const cmd = sendSpy.mock.calls[0][0] as GetParameterCommand;
    expect(cmd.input.WithDecryption).toBe(true);
    expect(cmd.input.Name).toBe(GIT_TOKEN_ARN);
  });
});
