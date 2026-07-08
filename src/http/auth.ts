// Bearer-token auth for the machine-facing routes (`/mcp`, `/api/*`) — docs/PLAN.md §6.
//
// Fleet agents and headless/CI callers can't do the interactive Entra OIDC flow the
// human web UI uses, so those routes are guarded by a shared bearer token instead.
// An ALB token-bypass rule (higher precedence than the OIDC rule) routes `/mcp` +
// `/api/*` straight to the container; the app then validates the token here against
// the `mcp-bearer-token` SSM secret.
//
// Two properties matter:
//   • **Fail closed.** With no configured token, nothing can authorize — an
//     unset/blank secret must never leave the read API open.
//   • **Constant-time compare.** The presented and expected tokens are compared with
//     `timingSafeEqual` so a caller can't recover the secret byte-by-byte from
//     response-time differences.

import { createHash, timingSafeEqual } from "node:crypto";

/**
 * The `Bearer <token>` form, capturing the token. Case-insensitive scheme; the
 * token is a single run of non-whitespace (`\S+`), so a header with embedded or
 * trailing spaces is rejected rather than silently captured — bearer tokens
 * never contain whitespace.
 */
const BEARER_RE = /^Bearer\s+(\S+)$/i;

/**
 * Is the request authorized? Extracts the token from an `Authorization: Bearer …`
 * header and compares it, in constant time, to the configured secret.
 *
 * Returns `false` — never throws — when the secret is unset (fail closed), the header
 * is missing or malformed, or the token does not match. A length mismatch short-circuits
 * before `timingSafeEqual` (which requires equal-length buffers); that leaks only the
 * secret's length, not its contents.
 */
export function isAuthorized(authorizationHeader: string | undefined, token: string | undefined): boolean {
  if (!token) return false;
  if (!authorizationHeader) return false;

  const match = BEARER_RE.exec(authorizationHeader);
  if (!match) return false;

  const presented = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(token, "utf8");
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(presented, expected);
}

/**
 * The opaque author principal for an authorized caller — the id a write is
 * attributed to (docs/PLAN.md §5: attribution uses the token subject). Returns
 * `undefined` for an unauthorized request (so a write can fail closed just like a
 * read), and otherwise an `agent:<hash>` id derived from the shared bearer secret.
 *
 * Two properties the corpus depends on:
 *   • **Opaque, never PII.** The principal is a truncated SHA-256 of the credential,
 *     so it is a stable pseudonym — never an email — and satisfies the schema's
 *     "author must not be email-shaped" rule.
 *   • **Server-derived.** It comes from the authenticated credential, not from the
 *     request body, so a caller cannot forge or inject an author.
 *
 * With a single shared bearer token every caller resolves to the same principal;
 * per-agent attribution arrives if/when the token surface gains per-caller subjects.
 */
export function authorPrincipal(
  authorizationHeader: string | undefined,
  token: string | undefined,
): string | undefined {
  if (!isAuthorized(authorizationHeader, token)) return undefined;
  const digest = createHash("sha256").update(token!, "utf8").digest("hex").slice(0, 16);
  return `agent:${digest}`;
}
