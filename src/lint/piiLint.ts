// PII CI linter — the corpus-repo backstop (see docs/PLAN.md §5; work issue #28).
//
// The write path already rejects email/phone shapes and forces an opaque author
// before a record ever lands in the corpus (`src/write/pii.ts`, #11). This linter
// is the *net over the whole corpus*: it re-scans every committed record so that
// anything which bypasses the write-time gate — a hand-edited direct commit, a
// record the curator emitted, imported seed data — still gets caught in CI.
//
// Two properties are load-bearing, and both come from reusing the write-time
// detector rather than re-deriving it:
//
//   • **Verdicts match the write-time gate.** We call `detectPii` from
//     `src/write/pii.ts` — the same regexes the write path uses — so a record CI
//     rejects is exactly one the write path would have rejected, and vice versa.
//   • **PII-safe reporting.** A finding names the *file*, the *field*, and the
//     *kind* ("email" / "phone-number"), never the matched value — so a failing
//     CI log can't itself leak the PII it caught.
//
// **Which fields are scanned.** We scan the free-text surface where PII actually
// hides — the record `body`, and the human-authored frontmatter fields `title`,
// `summary`, `aliases`, `author`, and each citation's `ref`. Scanning `author`
// enforces the "opaque author, never an email" rule; scanning citation `ref`s
// enforces "citations carry no author handles". We deliberately do *not* scan the
// machine-generated fields (`id`, `snapshot_sha`, `created`/`last_verified`,
// `supersedes`) or the controlled-vocabulary slug fields (`repos`, `concepts`,
// `capabilities`): they cannot carry free-form PII, and a git `snapshot_sha` can
// contain a long decimal run that would trip the phone-number heuristic and fail a
// clean corpus. A record whose frontmatter envelope or YAML is malformed is scanned
// wholesale (raw text) rather than skipped, and a human-authored field that parsed to
// the *wrong* YAML type (e.g. `author: ["a@b.com"]`) is still scanned by descending
// into its string leaves — so neither a broken nor a schema-invalid record can smuggle
// PII past the net.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import YAML from "yaml";
import { CORPUS_LAYOUT, RECORD_EXT } from "../corpus/layout.js";
import { splitFrontmatter } from "../corpus/schema.js";
import { detectPii, type PiiKind } from "../write/pii.js";

/** A PII match tied to the record file it was found in. Names file/field/kind, never the value. */
export interface PiiLintFinding {
  /** Corpus-relative path of the offending file, e.g. `records/01J….md`. */
  readonly file: string;
  /** Which field matched, e.g. `body`, `author`, `citations[0].ref`. */
  readonly field: string;
  /** What kind of PII matched. */
  readonly kind: PiiKind;
}

/** The outcome of scanning a corpus: clean-or-not, how many records were scanned, and any findings. */
export interface PiiLintResult {
  readonly clean: boolean;
  readonly filesScanned: number;
  readonly findings: readonly PiiLintFinding[];
}

/**
 * Collect every string leaf reachable from `value` into `fields`, keyed by a
 * report path built from `prefix` (e.g. `author`, `author[0]`, `title.text`). A
 * human-authored field is scanned whatever YAML shape it takes — a scalar string,
 * but also a *schema-invalid* array/object (`author: ["a@b.com"]`,
 * `title: {text: "…@…"}`) — so a type-mismatched-but-parseable record can't smuggle
 * PII past a plain `typeof === "string"` gate. Non-string scalars (numbers,
 * booleans, null) carry no free-form PII and are ignored.
 */
function collectStrings(value: unknown, prefix: string, fields: Record<string, string>): void {
  if (typeof value === "string") {
    fields[prefix] = value;
  } else if (Array.isArray(value)) {
    value.forEach((item, i) => collectStrings(item, `${prefix}[${i}]`, fields));
  } else if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      collectStrings(nested, `${prefix}.${key}`, fields);
    }
  }
}

/**
 * Pull the scannable free-text fields out of a single record's markdown, keyed by
 * a human-readable field name for reporting. Reuses the record parser's
 * {@link splitFrontmatter} and the same YAML parser the store uses, so this never
 * re-implements the envelope format. A malformed envelope/YAML, or YAML that parses
 * to a non-mapping top-level value (a bare scalar or a list), falls back to scanning
 * the raw text so a broken or schema-invalid record is never silently skipped.
 */
function scannableFields(markdown: string): Record<string, string> {
  const fields: Record<string, string> = {};

  let raw: string;
  let body: string;
  try {
    ({ raw, body } = splitFrontmatter(markdown));
  } catch {
    // No parseable frontmatter envelope — scan the whole file so a frontmatter-less
    // blob still can't slip PII past the backstop.
    fields.content = markdown;
    return fields;
  }
  fields.body = body;

  let frontmatter: unknown;
  try {
    frontmatter = YAML.parse(raw);
  } catch {
    // Malformed YAML — scan the raw frontmatter text wholesale rather than skip it.
    fields.frontmatter = raw;
    return fields;
  }

  if (frontmatter !== null && typeof frontmatter === "object" && !Array.isArray(frontmatter)) {
    const record = frontmatter as Record<string, unknown>;
    // Scan each human-authored field whatever shape it parsed to, so a
    // schema-invalid value (wrong YAML type) is still caught rather than skipped.
    for (const key of ["title", "summary", "author", "aliases"] as const) {
      collectStrings(record[key], key, fields);
    }
    const { citations } = record;
    if (Array.isArray(citations)) {
      citations.forEach((citation, i) => {
        if (citation !== null && typeof citation === "object") {
          collectStrings((citation as Record<string, unknown>).ref, `citations[${i}].ref`, fields);
        } else {
          // Schema-invalid citation entry (not an object) — scan it wholesale so a
          // `citations: ["jane@…"]` can't slip past the ref-only extraction.
          collectStrings(citation, `citations[${i}]`, fields);
        }
      });
    }
  } else {
    // Top-level frontmatter parsed but isn't a mapping (a bare scalar or a YAML
    // list) — there's no per-field structure to extract, so scan the raw text
    // wholesale, same as the malformed-YAML fallback above.
    fields.frontmatter = raw;
  }

  return fields;
}

/**
 * Scan every record file under `<corpusRoot>/records/` for PII, returning one
 * {@link PiiLintFinding} per (file, field, kind) match. A corpus with no `records/`
 * directory is treated as clean (nothing to scan). Values are never returned.
 */
export function lintCorpusPii(corpusRoot: string): PiiLintResult {
  const recordsDir = path.join(corpusRoot, CORPUS_LAYOUT.records);
  const findings: PiiLintFinding[] = [];
  let filesScanned = 0;

  if (fs.existsSync(recordsDir)) {
    const files = fs
      .readdirSync(recordsDir)
      .filter((name) => name.endsWith(RECORD_EXT))
      .sort();
    for (const name of files) {
      filesScanned += 1;
      const file = `${CORPUS_LAYOUT.records}/${name}`;
      const markdown = fs.readFileSync(path.join(recordsDir, name), "utf8");
      for (const { field, kind } of detectPii(scannableFields(markdown))) {
        findings.push({ file, field, kind });
      }
    }
  }

  return { clean: findings.length === 0, filesScanned, findings };
}

/** Render findings as one `file — field: kind` line each. Never prints a value. */
export function formatFindings(findings: readonly PiiLintFinding[]): string {
  return findings.map((f) => `  ${f.file}  —  ${f.field}: ${f.kind}`).join("\n");
}

const USAGE = `Usage: lint:pii [corpus-dir]

Scans <corpus-dir>/records/*.md for email addresses and phone numbers using the
same detector as the write-time gate, and fails (exit 1) on any match. Reports the
offending file + field/kind; the matched value is never printed.

  corpus-dir   corpus root to scan (default: $KB_CORPUS or the current directory)
`;

/** IO sinks, injectable so tests can capture output without spawning a process. */
export interface PiiLintIO {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

/** Run the linter over a corpus dir. Returns a process exit code (0 clean, 1 PII, 2 misuse). */
export function runPiiLint(argv: readonly string[], io: PiiLintIO): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.out(USAGE);
    return 0;
  }
  const positional = argv.filter((arg) => !arg.startsWith("-"));
  if (positional.length > 1) {
    io.err(`too many arguments: expected at most one corpus dir, got ${positional.length}`);
    io.err("");
    io.err(USAGE);
    return 2;
  }

  const corpusRoot = positional[0] ?? process.env["KB_CORPUS"] ?? ".";
  const result = lintCorpusPii(corpusRoot);
  const records = `${result.filesScanned} record${result.filesScanned === 1 ? "" : "s"}`;

  if (result.clean) {
    io.out(`PII lint: clean (${records} scanned in ${corpusRoot})`);
    return 0;
  }

  const count = `${result.findings.length} finding${result.findings.length === 1 ? "" : "s"}`;
  io.err(`PII lint: FAILED — ${count} across ${records} in ${corpusRoot}:`);
  io.err(formatFindings(result.findings));
  io.err("");
  io.err(
    "The matched values are never printed. To remediate a flagged record, remove the " +
      "email/phone from the named field (opaque author ids only, no contact details in " +
      "prose or citations) and re-commit — see docs/data-model.md (PII stance).",
  );
  return 1;
}

function main(): void {
  process.exitCode = runPiiLint(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
