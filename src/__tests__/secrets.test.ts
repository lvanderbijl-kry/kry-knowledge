// Secrets bootstrap test: KRY_SECRETS (space-separated NAME=arn pairs) resolves
// to process.env via a batched SSM GetParameters call. Uses an injected fake SSM
// client so no live AWS is touched.

import { describe, it, expect, afterEach, vi } from "vitest";
import { GetParametersCommand } from "@aws-sdk/client-ssm";
import { loadKrySecrets, type SsmParameterFetcher } from "../secrets.js";

/** A fake SSM that returns a Value for each known ARN and reports the rest invalid. */
function fakeSsm(values: Record<string, string>): SsmParameterFetcher & { calls: number } {
  return {
    calls: 0,
    async send(command: GetParametersCommand) {
      this.calls++;
      const names = (command.input.Names ?? []) as string[];
      const Parameters = names
        .filter((n) => n in values)
        .map((n) => ({ Name: n, Value: values[n] }));
      const InvalidParameters = names.filter((n) => !(n in values));
      return { Parameters, InvalidParameters };
    },
  };
}

const TOUCHED = ["KRY_SECRETS", "GIT_TOKEN", "MCP_BEARER_TOKEN", "AWS_REGION"];

afterEach(() => {
  for (const k of TOUCHED) delete process.env[k];
  vi.restoreAllMocks();
});

describe("loadKrySecrets", () => {
  it("resolves NAME=arn pairs into process.env", async () => {
    process.env["KRY_SECRETS"] =
      "GIT_TOKEN=/Production/knowledge-service/git-token MCP_BEARER_TOKEN=/Production/knowledge-service/mcp-bearer-token";
    const ssm = fakeSsm({
      "/Production/knowledge-service/git-token": "ghp_secret",
      "/Production/knowledge-service/mcp-bearer-token": "bearer_secret",
    });

    await loadKrySecrets({ client: ssm });

    expect(process.env["GIT_TOKEN"]).toBe("ghp_secret");
    expect(process.env["MCP_BEARER_TOKEN"]).toBe("bearer_secret");
    // A single batched GetParameters call, not one per secret.
    expect(ssm.calls).toBe(1);
  });

  it("is a no-op when KRY_SECRETS is unset", async () => {
    const ssm = fakeSsm({});
    await loadKrySecrets({ client: ssm });
    expect(ssm.calls).toBe(0);
    expect(process.env["GIT_TOKEN"]).toBeUndefined();
  });

  it("logs and continues when a parameter is missing, without setting it", async () => {
    process.env["KRY_SECRETS"] = "GIT_TOKEN=/Production/knowledge-service/git-token";
    const ssm = fakeSsm({}); // ARN not present → reported invalid
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await loadKrySecrets({ client: ssm });

    expect(process.env["GIT_TOKEN"]).toBeUndefined();
    expect(errSpy).toHaveBeenCalled();
  });

  it("does not include a secret value in the SSM request beyond its ARN", async () => {
    process.env["KRY_SECRETS"] = "GIT_TOKEN=/Production/knowledge-service/git-token";
    const ssm = fakeSsm({ "/Production/knowledge-service/git-token": "ghp_secret" });
    const sendSpy = vi.spyOn(ssm, "send");

    await loadKrySecrets({ client: ssm });

    const cmd = sendSpy.mock.calls[0][0] as GetParametersCommand;
    expect(cmd.input.WithDecryption).toBe(true);
    expect(cmd.input.Names).toEqual(["/Production/knowledge-service/git-token"]);
  });
});
