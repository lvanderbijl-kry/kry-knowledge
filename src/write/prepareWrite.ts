// prepareWrite — the canonical validate + stamp + dedup step for appending a
// record (docs/PLAN.md §5 Phase 3; work issue #11). Extracted out of
// `WriteService` (issue #64) so the git-backed service write path and the local
// `kb write` CLI (no git, batchable) share one implementation instead of two
// forks that could drift.
//
// This module does no I/O: it validates a draft, rejects PII, stamps the
// server-owned fields (id/dates/trust/citation snapshots), and computes dedup
// candidates against a caller-supplied pre-write model. The caller decides what
// to do with the resulting markdown — `WriteService` hands it to `GitCorpus`'s
// commit+push `prepare()`; `kb write` just writes the file to a local clone.
//
// Invariants (mirrors `WriteService`'s header):
//   • **Server-owned identity.** `id`, `author`, `trust`, `created`/`last_verified`
//     and citation `captured` dates are set here, never taken from the caller.
//   • **Opaque author.** An email-shaped author is refused.
//   • **PII-free.** Title/summary/body are scanned and rejected before anything
//     is written.

import {
  frontmatterSchema,
  serializeRecord,
  RecordParseError,
  type Citation,
  type Frontmatter,
  type RecordKind,
} from "../corpus/schema.js";
import { CORPUS_LAYOUT, RECORD_EXT } from "../corpus/layout.js";
import type { Vocabulary } from "../corpus/Vocabulary.js";
import { monotonicUlidFactory, type UlidFactory } from "../corpus/ulid.js";
import type { ReadModel } from "../read/ReadModel.js";
import { assertNoPii } from "./pii.js";
import { findCandidates, type DedupCandidate } from "./candidates.js";

export type { DedupCandidate };

/** An email-shaped value — an author must never be one (mirrors schema.ts). */
const EMAIL_SHAPED = /[^@\s]+@[^@\s]+\.[^@\s]+/;

/**
 * Shared across calls that don't inject their own `opts.ulid`, so back-to-back
 * writes in the same process stay strictly increasing within a millisecond
 * instead of each starting a fresh monotonic sequence from scratch.
 */
const defaultUlidFactory: UlidFactory = monotonicUlidFactory();

/** Raised for a write failure that is the *caller's* fault (→ 400 / CLI exit 1). */
export class WriteValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriteValidationError";
  }
}

/** A caller-supplied citation. `captured` is stamped when omitted. */
export interface CitationInput {
  readonly ref: string;
  readonly snapshot_sha: string;
  readonly captured?: string;
}

/**
 * The write payload a caller supplies. Notably absent: `id`, `author`, `trust`,
 * `created`/`last_verified` — all server-owned. New writes are always `proposed`;
 * canonical promotion is a separate curator path.
 */
export interface WriteInput {
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly repos: readonly string[];
  readonly concepts: readonly string[];
  readonly capabilities: readonly string[];
  readonly kind: RecordKind;
  readonly citations?: readonly CitationInput[];
  readonly aliases?: readonly string[];
  /** The id of a record this one replaces (optional). */
  readonly supersedes?: string;
}

/** Per-write context resolved from the authenticated caller — never from the body. */
export interface WriteContext {
  /** The opaque author principal the record is attributed to. */
  readonly author: string;
}

export interface PrepareWriteOptions {
  /** Controlled vocabulary; when set, concept/capability tags are validated. */
  readonly vocabulary?: Vocabulary;
  /**
   * The *pre-write* resident model to compute dedup candidates against, so a new
   * record never matches itself. Omitted → no candidates are computed (an empty
   * array), e.g. when the caller has no resident model to hand.
   */
  readonly model?: ReadModel;
  /** Id factory; injectable for deterministic tests/callers. Defaults to a monotonic ULID factory. */
  readonly ulid?: UlidFactory;
  /** Clock for date fields; injectable for deterministic tests/callers. Defaults to now. */
  readonly now?: () => Date;
}

/** The validated, stamped result of preparing a write — not yet persisted. */
export interface PreparedWrite {
  readonly id: string;
  /** Corpus-relative path the record should be written to. */
  readonly path: string;
  readonly frontmatter: Frontmatter;
  readonly body: string;
  /** The serialized markdown-with-frontmatter document, ready to write verbatim. */
  readonly markdown: string;
  /** Existing records that resemble the new one — supersede/merge candidates. */
  readonly candidates: DedupCandidate[];
}

/** `YYYY-MM-DD` in UTC. */
function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Validate a draft, reject PII, stamp server-owned fields, and compute dedup
 * candidates. Does not touch disk or git — the caller persists {@link PreparedWrite.markdown}.
 *
 * Throws {@link WriteValidationError}, {@link import("./pii.js").PiiRejectedError},
 * {@link RecordParseError}, or {@link import("../corpus/Vocabulary.js").VocabularyError}
 * on a bad draft.
 */
export function prepareWrite(
  input: WriteInput,
  ctx: WriteContext,
  opts: PrepareWriteOptions = {},
): PreparedWrite {
  // 1. PII gate over free text — before we allocate an id or touch disk.
  assertNoPii({ title: input.title, summary: input.summary, body: input.body });

  // 2. Server-owned attribution. The author is the authenticated principal, never
  //    the caller's input; refuse an email-shaped principal defensively.
  if (EMAIL_SHAPED.test(ctx.author)) {
    throw new WriteValidationError("author principal must be an opaque id, never an email");
  }

  // 3. Assemble the frontmatter with server-owned id/dates/trust and snapshotted
  //    citations, then validate structurally + against the vocabulary.
  const nextId = opts.ulid ?? defaultUlidFactory;
  const now = opts.now ?? (() => new Date());
  const id = nextId();
  const today = toIsoDate(now());
  const citations: Citation[] = (input.citations ?? []).map((c) => ({
    ref: c.ref,
    snapshot_sha: c.snapshot_sha,
    captured: c.captured ?? today,
  }));
  const frontmatter = {
    id,
    title: input.title,
    summary: input.summary,
    // New writes always enter as `proposed`; canonical promotion is curator-owned.
    trust: "proposed" as const,
    kind: input.kind,
    repos: [...input.repos],
    concepts: [...input.concepts],
    capabilities: [...input.capabilities],
    aliases: [...(input.aliases ?? [])],
    citations,
    author: ctx.author,
    created: today,
    last_verified: today,
    ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
  };

  const parsed = frontmatterSchema.safeParse(frontmatter);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message))
      .join("; ");
    throw new RecordParseError(`invalid record frontmatter — ${details}`);
  }
  if (opts.vocabulary) {
    opts.vocabulary.assertValidConcepts(parsed.data.concepts);
    opts.vocabulary.assertValidCapabilities(parsed.data.capabilities);
  }

  // 4. Dedup/supersede candidates from the *pre-write* corpus (so the new record
  //    never matches itself). Empty when the caller has no resident model.
  const candidates = opts.model
    ? findCandidates(opts.model, {
        title: input.title,
        summary: input.summary,
        body: input.body,
        repos: parsed.data.repos,
        concepts: parsed.data.concepts,
        capabilities: parsed.data.capabilities,
      })
    : [];

  const path = `${CORPUS_LAYOUT.records}/${id}${RECORD_EXT}`;
  const markdown = serializeRecord({ frontmatter: parsed.data, body: input.body });

  return { id, path, frontmatter: parsed.data, body: input.body, markdown, candidates };
}
