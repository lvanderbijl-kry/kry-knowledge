// WriteService — the append-a-record write path over MCP + REST (docs/PLAN.md §5
// Phase 3; work issue #11).
//
// A single `knowledge_write` does the whole ceremony an agent shouldn't have to:
// validate the draft, reject PII, stamp attribution + citation snapshots, surface
// dedup/supersede candidates, append the record file, regenerate the derived +
// compiled tiers, and commit + push to the corpus repo (pull-rebase-retry on a
// push race). The write surface is deliberately small: writers only *append*; all
// restructuring/promotion is curator-owned.
//
// Invariants:
//   • **Server-owned identity.** `id`, `author`, `trust`, `created`/`last_verified`
//     and citation `captured` dates are set here, never taken from the caller — so
//     a write can't forge attribution or backdate itself.
//   • **Opaque author.** `author` is the authenticated principal (an opaque id);
//     an email-shaped author is refused (defence in depth over the schema rule).
//   • **PII-free.** Title/summary/body are scanned and rejected before anything is
//     written (the corpus-repo CI linter #28 is the backstop).
//   • **Single-writer, serialized.** Runs at `desired_count = 1`; an in-process
//     mutex serializes writes so concurrent calls never interleave git state.

import fs from "node:fs";
import nodePath from "node:path";
import { GitCorpus, type CommitterIdentity } from "../corpus/GitCorpus.js";
import { CORPUS_LAYOUT, RECORD_EXT } from "../corpus/layout.js";
import { RecordStore } from "../corpus/RecordStore.js";
import { regenerateCorpus } from "../corpus/generators.js";
import { regenerateCompiled, type Altitude } from "../corpus/curator.js";
import {
  frontmatterSchema,
  serializeRecord,
  RecordParseError,
  type Citation,
  type Frontmatter,
  type RecordKind,
} from "../corpus/schema.js";
import type { Vocabulary } from "../corpus/Vocabulary.js";
import { monotonicUlidFactory, type UlidFactory } from "../corpus/ulid.js";
import { ReadModel } from "../read/ReadModel.js";
import { assertNoPii } from "./pii.js";
import { findCandidates, type DedupCandidate } from "./candidates.js";

/** An email-shaped value — an author must never be one (mirrors schema.ts). */
const EMAIL_SHAPED = /[^@\s]+@[^@\s]+\.[^@\s]+/;

/** A caller-supplied citation. `captured` is stamped by the service when omitted. */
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

/** The outcome of a successful write. */
export interface WriteResult {
  readonly id: string;
  /** Corpus-relative path of the appended record file. */
  readonly path: string;
  readonly frontmatter: Frontmatter;
  /** The pushed commit SHA. */
  readonly commit: string;
  /** Existing records that resemble the new one — supersede/merge candidates. */
  readonly candidates: DedupCandidate[];
}

/** Base class for write failures that are the *caller's* fault (→ 400 / tool error). */
export class WriteValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriteValidationError";
  }
}

/**
 * A minimal view of the resident read-model holder — structurally compatible with
 * index.ts's `ReadModelHolder`, declared here so this module doesn't depend on the
 * HTTP layer (which depends on it).
 */
export interface ModelHolder {
  model?: ReadModel;
}

/** A minimal view of the boot index state, so we can keep its record count fresh. */
export interface CountState {
  recordCount: number;
}

export interface WriteServiceOptions {
  /** The corpus checkout to append to and push from (the same clone the read path booted). */
  readonly corpus: GitCorpus;
  /** Local corpus root — `corpus.localPath`. */
  readonly root: string;
  /** Controlled vocabulary; when set, concept/capability tags are validated. */
  readonly vocabulary?: Vocabulary;
  /** Reference "today" for staleness in the rebuilt model + recompiled tier. (The citation `captured` default comes from `now()`, not this.) */
  readonly asOf: string;
  /** Override per-altitude TTL months for the rebuilt model + recompiled tier. */
  readonly ttlMonths?: Partial<Record<Altitude, number>>;
  /** Resident model holder; the new model is swapped in after a successful write. */
  readonly models?: ModelHolder;
  /** Boot index state; its record count is refreshed after a successful write. */
  readonly indexState?: CountState;
  /** Remote branch to push to. Defaults to `main`. */
  readonly branch?: string;
  /** Committer identity for the write commit. */
  readonly committer?: CommitterIdentity;
  /** Id factory; injectable for deterministic tests. Defaults to a monotonic ULID factory. */
  readonly ulid?: UlidFactory;
  /** Clock for date fields; injectable for deterministic tests. Defaults to now. */
  readonly now?: () => Date;
}

/** `YYYY-MM-DD` in UTC. */
function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export class WriteService {
  private readonly corpus: GitCorpus;
  private readonly root: string;
  private readonly vocabulary?: Vocabulary;
  private readonly asOf: string;
  private readonly ttlMonths?: Partial<Record<Altitude, number>>;
  private readonly models?: ModelHolder;
  private readonly indexState?: CountState;
  private readonly branch: string;
  private readonly committer?: CommitterIdentity;
  private readonly nextId: UlidFactory;
  private readonly now: () => Date;

  /** Tail of the serialization chain — writes run one at a time (single-writer). */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: WriteServiceOptions) {
    this.corpus = opts.corpus;
    this.root = opts.root;
    this.vocabulary = opts.vocabulary;
    this.asOf = opts.asOf;
    this.ttlMonths = opts.ttlMonths;
    this.models = opts.models;
    this.indexState = opts.indexState;
    this.branch = opts.branch ?? "main";
    this.committer = opts.committer;
    this.nextId = opts.ulid ?? monotonicUlidFactory();
    this.now = opts.now ?? (() => new Date());
  }

  /**
   * Append a record and push it to the corpus. Validates + rejects PII, stamps
   * server-owned fields, computes dedup candidates against the current corpus,
   * writes `records/<id>.md`, regenerates the derived + compiled tiers, and commits
   * + pushes (pull-rebase-retry). On success the resident read model is rebuilt so
   * subsequent reads see the new record. Serialized against other writes.
   *
   * Throws {@link WriteValidationError} / {@link import("./pii.js").PiiRejectedError} /
   * {@link RecordParseError} / {@link import("../corpus/Vocabulary.js").VocabularyError}
   * on a bad draft (caller error, nothing written), and
   * {@link import("../corpus/GitCorpus.js").PushRaceError} if the push can't land.
   */
  write(input: WriteInput, ctx: WriteContext): Promise<WriteResult> {
    // Chain onto the queue regardless of the previous write's outcome, so one
    // failed write never wedges the writer.
    const run = this.queue.then(
      () => this.writeLocked(input, ctx),
      () => this.writeLocked(input, ctx),
    );
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async writeLocked(input: WriteInput, ctx: WriteContext): Promise<WriteResult> {
    // 1. PII gate over free text — before we allocate an id or touch disk.
    assertNoPii({ title: input.title, summary: input.summary, body: input.body });

    // 2. Server-owned attribution. The author is the authenticated principal, never
    //    the caller's input; refuse an email-shaped principal defensively.
    if (EMAIL_SHAPED.test(ctx.author)) {
      throw new WriteValidationError("author principal must be an opaque id, never an email");
    }

    // 3. Assemble the frontmatter with server-owned id/dates/trust and snapshotted
    //    citations, then validate structurally + against the vocabulary.
    const id = this.nextId();
    const today = toIsoDate(this.now());
    const citations: Citation[] = (input.citations ?? []).map((c) => ({
      ref: c.ref,
      snapshot_sha: c.snapshot_sha,
      captured: c.captured ?? today,
    }));
    const frontmatter = {
      id,
      title: input.title,
      summary: input.summary,
      // New agent writes enter as `proposed`; canonical promotion is curator-owned.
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
    if (this.vocabulary) {
      this.vocabulary.assertValidConcepts(parsed.data.concepts);
      this.vocabulary.assertValidCapabilities(parsed.data.capabilities);
    }

    // 4. Dedup/supersede candidates from the *pre-write* corpus (so the new record
    //    never matches itself). Empty when the corpus isn't resident yet.
    const candidates = this.models?.model
      ? findCandidates(this.models.model, {
          title: input.title,
          summary: input.summary,
          body: input.body,
          repos: parsed.data.repos,
          concepts: parsed.data.concepts,
          capabilities: parsed.data.capabilities,
        })
      : [];

    // 5. Persist: write the record file + regenerate, replayed on each push attempt
    //    so a push race re-derives the tiers over the winner's records too.
    const relPath = `${CORPUS_LAYOUT.records}/${id}${RECORD_EXT}`;
    const recordMarkdown = serializeRecord({ frontmatter: parsed.data, body: input.body });
    const prepare = (): void => {
      const abs = nodePath.join(this.root, relPath);
      fs.mkdirSync(nodePath.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, recordMarkdown, "utf8");
      regenerateCorpus(this.root);
      regenerateCompiled(this.root, { asOf: this.asOf, ttlMonths: this.ttlMonths });
    };

    const commit = await this.corpus.commitAndPush({
      message: `Append record ${id}\n\n${parsed.data.title}`,
      branch: this.branch,
      committer: this.committer,
      prepare,
    });

    // 6. Refresh the resident read model so the write is immediately visible to reads.
    this.refreshModel();

    return { id, path: relPath, frontmatter: parsed.data, commit, candidates };
  }

  /** Rebuild the resident model from disk and swap it in, closing the previous one. */
  private refreshModel(): void {
    if (!this.models) return;
    const records = new RecordStore(this.root).list();
    const fresh = ReadModel.build(records, { asOf: this.asOf, ttlMonths: this.ttlMonths });
    const previous = this.models.model;
    this.models.model = fresh;
    if (this.indexState) this.indexState.recordCount = fresh.recordCount;
    previous?.close();
  }
}

// ── request-shape coercion (shared by the MCP tool and the REST route) ──────────

const RECORD_KINDS: readonly RecordKind[] = ["synthesis", "evidence"];

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new WriteValidationError(`${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new WriteValidationError(`'${key}' is required and must be a non-empty string`);
  }
  return value;
}

/** A string array field. Accepts a single string as a one-element list. Defaults to `[]`. */
function stringArray(args: Record<string, unknown>, key: string): string[] {
  const value = args[key];
  if (value === undefined) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value as string[];
  throw new WriteValidationError(`'${key}' must be a string or array of strings`);
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new WriteValidationError(`'${key}' must be a non-empty string when present`);
  }
  return value;
}

function parseCitations(args: Record<string, unknown>): CitationInput[] | undefined {
  const value = args["citations"];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new WriteValidationError("'citations' must be an array");
  return value.map((raw, i) => {
    const c = asObject(raw, `citations[${i}]`);
    return {
      ref: requireString(c, "ref"),
      snapshot_sha: requireString(c, "snapshot_sha"),
      captured: optionalString(c, "captured"),
    };
  });
}

/**
 * Coerce an untrusted `knowledge_write` argument object (from the MCP tool call or
 * the REST body) into a {@link WriteInput}. Structural only — the record schema and
 * vocabulary do the deep validation in {@link WriteService.write}. Throws
 * {@link WriteValidationError} on a shape it can't accept.
 */
export function parseWriteInput(raw: unknown): WriteInput {
  const args = asObject(raw, "arguments");
  const kind = requireString(args, "kind");
  if (!RECORD_KINDS.includes(kind as RecordKind)) {
    throw new WriteValidationError(`'kind' must be one of: ${RECORD_KINDS.join(", ")}`);
  }
  return {
    title: requireString(args, "title"),
    summary: requireString(args, "summary"),
    body: requireString(args, "body"),
    repos: stringArray(args, "repos"),
    concepts: stringArray(args, "concepts"),
    capabilities: stringArray(args, "capabilities"),
    kind: kind as RecordKind,
    citations: parseCitations(args),
    aliases: stringArray(args, "aliases"),
    supersedes: optionalString(args, "supersedes"),
  };
}
