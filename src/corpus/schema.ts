// Corpus record schema — the frontmatter contract every knowledge record obeys.
//
// A record is a markdown file with a YAML frontmatter block (see docs/PLAN.md §2):
//
//     ---
//     id: 01J...            # ULID, assigned by the service
//     title: ...
//     ...
//     ---
//     <cited prose>
//
// This module owns two responsibilities:
//   1. The `zod` schema that structurally validates the frontmatter.
//   2. Parse/serialize helpers for the markdown-with-frontmatter envelope.
//
// Controlled-vocabulary validation (are these concept/capability *slugs* known?)
// lives in `Vocabulary`; pass one to `parseRecord` to enforce it at parse time.

import { z } from "zod";
import YAML from "yaml";
import type { Vocabulary } from "./Vocabulary.js";

/** ISO calendar date, `YYYY-MM-DD`. Stored as a string so frontmatter round-trips verbatim. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Crockford base32 ULID (26 chars, excludes I, L, O, U). */
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * An email-shaped value: `local@domain.tld`. `author` is an opaque id assigned by
 * the service (an agent id or opaque user id), so anything email-shaped is rejected
 * — the corpus must never carry PII.
 */
const EMAIL_SHAPED = /[^@\s]+@[^@\s]+\.[^@\s]+/;

/**
 * A record's **detail axis** — set by the author. `synthesis` is distilled,
 * cross-referenced prose; `evidence` is closer to raw primary material. This is
 * distinct from a page's *altitude* (L1/L2/L3), which is not a record field: the
 * curator assigns it from a page's `repos` scope (see the structural-curator).
 */
export const RECORD_KINDS = ["synthesis", "evidence"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

const isoDate = (field: string) =>
  z.string().regex(ISO_DATE, `${field} must be an ISO date (YYYY-MM-DD)`);

const ulid = (field: string) =>
  z.string().regex(ULID, `${field} must be a ULID`);

/** A single cited source location plus the snapshot it was captured against. */
export const citationSchema = z
  .object({
    ref: z.string().min(1, "citation.ref is required"),
    snapshot_sha: z.string().min(1, "citation.snapshot_sha is required"),
    captured: isoDate("citation.captured"),
  })
  .strict();

/** The full frontmatter contract. `.strict()` rejects unknown keys with a clear error. */
export const frontmatterSchema = z
  .object({
    id: ulid("id"),
    title: z.string().min(1, "title is required"),
    summary: z.string().min(1, "summary is required"),
    kind: z.enum(RECORD_KINDS, {
      errorMap: () => ({ message: "kind must be 'synthesis' or 'evidence'" }),
    }),
    trust: z.enum(["proposed", "canonical"], {
      errorMap: () => ({ message: "trust must be 'proposed' or 'canonical'" }),
    }),
    repos: z.array(z.string().min(1)),
    concepts: z.array(z.string().min(1)),
    capabilities: z.array(z.string().min(1)),
    aliases: z.array(z.string().min(1)).default([]),
    citations: z.array(citationSchema).default([]),
    author: z
      .string()
      .min(1, "author is required")
      .refine((value) => !EMAIL_SHAPED.test(value), {
        message: "author must be an opaque id (agent/user id), never an email",
      }),
    created: isoDate("created"),
    last_verified: isoDate("last_verified"),
    supersedes: ulid("supersedes").optional(),
  })
  .strict();

export type Citation = z.infer<typeof citationSchema>;
export type Frontmatter = z.infer<typeof frontmatterSchema>;

/** A parsed record: validated frontmatter plus the markdown body that followed it. */
export interface KnowledgeRecord {
  readonly frontmatter: Frontmatter;
  readonly body: string;
}

/** Raised for any failure while parsing or validating a record. */
export class RecordParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordParseError";
  }
}

// Frontmatter block: a leading `---` line, YAML up to a closing `---` line, then the body.
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?([\s\S]*)$/;

/** Split a markdown document into its raw YAML frontmatter and its body. */
export function splitFrontmatter(markdown: string): { raw: string; body: string } {
  const match = FRONTMATTER_RE.exec(markdown);
  if (!match) {
    throw new RecordParseError(
      "document does not start with a '---' YAML frontmatter block",
    );
  }
  return { raw: match[1], body: match[2] };
}

function formatZodError(error: z.ZodError): string {
  const details = error.issues
    .map((issue) => {
      const path = issue.path.join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
  return `invalid record frontmatter — ${details}`;
}

export interface ParseOptions {
  /** When supplied, concept/capability tags are validated against the glossary. */
  readonly vocabulary?: Vocabulary;
}

/**
 * Parse a markdown-with-frontmatter document into a validated {@link KnowledgeRecord}.
 * Throws {@link RecordParseError} on a malformed envelope, invalid YAML, a schema
 * violation, or (when a vocabulary is given) an unknown concept/capability slug.
 */
export function parseRecord(markdown: string, opts: ParseOptions = {}): KnowledgeRecord {
  const { raw, body } = splitFrontmatter(markdown);

  let data: unknown;
  try {
    data = YAML.parse(raw);
  } catch (err) {
    throw new RecordParseError(`invalid YAML frontmatter: ${(err as Error).message}`);
  }

  const result = frontmatterSchema.safeParse(data);
  if (!result.success) {
    throw new RecordParseError(formatZodError(result.error));
  }
  const frontmatter = result.data;

  if (opts.vocabulary) {
    opts.vocabulary.assertValidConcepts(frontmatter.concepts);
    opts.vocabulary.assertValidCapabilities(frontmatter.capabilities);
  }

  return { frontmatter, body };
}

/**
 * Serialize a record back into markdown-with-frontmatter. Inverse of {@link parseRecord}:
 * `parseRecord(serializeRecord(r))` yields a record deep-equal to `r`.
 */
export function serializeRecord(record: KnowledgeRecord): string {
  const yaml = YAML.stringify(record.frontmatter);
  return `---\n${yaml}---\n${record.body}`;
}
