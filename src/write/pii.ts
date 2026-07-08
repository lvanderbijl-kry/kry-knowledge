// Write-time PII rejection — a deterministic, regex-only gate the write path runs
// over a record's free text (title / summary / body) before it ever touches the
// corpus (see docs/PLAN.md §5 Phase 3; work issue #11).
//
// The corpus is a shared, git-backed knowledge base: an email address or phone
// number that lands in it is durable (git history) and hard to expunge, so we
// refuse the write up front. This is intentionally a *coarse* first line of
// defence — the corpus-repo CI linter (#28) is the backstop, so we err towards
// rejecting rather than towards precision. The two properties that matter:
//
//   • **Deterministic.** Pure regex over the text — same input, same verdict, no
//     clock/network/model — so a write's acceptance never depends on anything but
//     its content.
//   • **PII-safe reporting.** A finding names the *field* and the *kind* of match
//     ("email" / "phone-number"), never the matched value, so surfacing or logging
//     a rejection can't itself leak the PII it caught.

/** An email-shaped value: `local@domain.tld`. */
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;

/**
 * A phone number written in international form: a leading `+` and 7–15 digits,
 * with spaces / dashes / dots / parens allowed between digits (e.g. `+46 70 123 45 67`).
 */
const PHONE_INTL_RE = /\+\d(?:[\s().-]?\d){6,14}/;

/**
 * A phone number written without a country code: a run of **9–15** digits (again,
 * grouping punctuation allowed), not embedded in a longer digit run. The 9-digit
 * floor is deliberate — it clears common non-phone numerics that do appear in
 * knowledge prose: an ISO date (`2026-07-03`, 8 digits), a line number, a port,
 * or a short id all fall below it, while Swedish/E.164-style numbers do not.
 */
const PHONE_LOCAL_RE = /(?<!\d)\d(?:[\s().-]?\d){8,14}(?!\d)/;

/** The kind of PII a finding matched — the label surfaced to the caller. */
export type PiiKind = "email" | "phone-number";

/** A PII match: which field it was found in and what kind — never the value. */
export interface PiiFinding {
  readonly field: string;
  readonly kind: PiiKind;
}

/** Raised by {@link assertNoPii} when a field contains PII. Message names fields/kinds only. */
export class PiiRejectedError extends Error {
  readonly findings: readonly PiiFinding[];
  constructor(findings: readonly PiiFinding[]) {
    const detail = findings.map((f) => `${f.field}: ${f.kind}`).join("; ");
    super(`rejected: PII detected — ${detail}`);
    this.name = "PiiRejectedError";
    this.findings = findings;
  }
}

/** The PII kinds present in a single string (email and/or phone-number), if any. */
function kindsIn(text: string): PiiKind[] {
  const kinds: PiiKind[] = [];
  if (EMAIL_RE.test(text)) kinds.push("email");
  if (PHONE_INTL_RE.test(text) || PHONE_LOCAL_RE.test(text)) kinds.push("phone-number");
  return kinds;
}

/**
 * Scan a set of named fields for PII, returning one {@link PiiFinding} per
 * (field, kind) match. An empty array means the fields are clean. The values are
 * never returned — only which field matched and what kind.
 */
export function detectPii(fields: Readonly<Record<string, string>>): PiiFinding[] {
  const findings: PiiFinding[] = [];
  for (const [field, value] of Object.entries(fields)) {
    for (const kind of kindsIn(value)) findings.push({ field, kind });
  }
  return findings;
}

/** Throw {@link PiiRejectedError} if any of the given fields contains PII. */
export function assertNoPii(fields: Readonly<Record<string, string>>): void {
  const findings = detectPii(fields);
  if (findings.length > 0) throw new PiiRejectedError(findings);
}
