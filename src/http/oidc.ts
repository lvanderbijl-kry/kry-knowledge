// OIDC identity for the human web UI — docs/PLAN.md §6.
//
// The ALB runs the Entra OIDC flow for the browsable UI and, on success,
// forwards the authenticated request to the container with an `x-amzn-oidc-data`
// header: a signed JWT (`header.payload.signature`, base64url) whose payload
// carries the user's claims (notably `email`). We read the email for
// attribution/audit on every read.
//
// Trust model. The ALB is the trust boundary: it *strips* any client-supplied
// `x-amzn-oidc-*` headers before adding its own, so a request that reaches the
// container with this header present was authenticated by the ALB. We therefore
// decode — but do not cryptographically verify — the JWT here: the signature can
// only be validated against the ALB's rotating regional public key, and the ALB
// has already done that upstream. What matters app-side is fail-closed:
//   • absent/blank header  → no identity → the web routes reject with 401;
//   • malformed JWT / no email → no identity → likewise rejected.
// So a caller can never reach a UI page without an ALB-issued identity.

/** An authenticated human, as read from the ALB's OIDC data header. */
export interface OidcIdentity {
  /** The user's email — the attribution key for reads (and future writes). */
  readonly email: string;
  /** The OIDC subject claim, when present. */
  readonly sub?: string;
}

/** Decode one base64url segment to a UTF-8 string, or `null` if it is not valid. */
function decodeSegment(segment: string): string | null {
  try {
    // Node's base64 decoder accepts base64url alphabet and tolerates missing
    // padding, so we can hand it the raw segment.
    return Buffer.from(segment, "base64url").toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Parse the `x-amzn-oidc-data` header into an {@link OidcIdentity}, or `null`
 * when it is missing, malformed, or carries no email. Never throws.
 *
 * A JWT is `header.payload.signature`; we only need the payload's `email`
 * (and `sub`). See the trust-model note above for why we decode rather than
 * verify.
 */
export function parseOidcData(header: string | string[] | undefined): OidcIdentity | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return null;

  const parts = raw.split(".");
  if (parts.length !== 3) return null;

  const json = decodeSegment(parts[1]);
  if (!json) return null;

  let claims: unknown;
  try {
    claims = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof claims !== "object" || claims === null) return null;

  const record = claims as Record<string, unknown>;
  const email = record["email"];
  if (typeof email !== "string" || email.length === 0) return null;

  const sub = record["sub"];
  return typeof sub === "string" && sub.length > 0 ? { email, sub } : { email };
}
