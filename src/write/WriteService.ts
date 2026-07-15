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
import { RecordStore } from "../corpus/RecordStore.js";
import { regenerateCorpus } from "../corpus/generators.js";
import { regenerateCompiled, type Altitude } from "../corpus/curator.js";
import type { Frontmatter, RecordKind } from "../corpus/schema.js";
import type { Vocabulary } from "../corpus/Vocabulary.js";
import { monotonicUlidFactory, type UlidFactory } from "../corpus/ulid.js";
import { ReadModel } from "../read/ReadModel.js";
import { prepareWrite, WriteValidationError, type DedupCandidate } from "./prepareWrite.js";
import type { CitationInput, WriteInput, WriteContext } from "./prepareWrite.js";

export { WriteValidationError };
export type { CitationInput, WriteInput, WriteContext };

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
    // Validate, reject PII, stamp server-owned fields, and compute dedup candidates
    // against the pre-write corpus — the canonical step shared with `kb write`.
    const prepared = prepareWrite(input, ctx, {
      vocabulary: this.vocabulary,
      model: this.models?.model,
      ulid: this.nextId,
      now: this.now,
    });

    // Persist: write the record file + regenerate, replayed on each push attempt
    // so a push race re-derives the tiers over the winner's records too.
    const prepare = (): void => {
      const abs = nodePath.join(this.root, prepared.path);
      fs.mkdirSync(nodePath.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, prepared.markdown, "utf8");
      regenerateCorpus(this.root);
      regenerateCompiled(this.root, { asOf: this.asOf, ttlMonths: this.ttlMonths });
    };

    const commit = await this.corpus.commitAndPush({
      message: `Append record ${prepared.id}\n\n${prepared.frontmatter.title}`,
      branch: this.branch,
      committer: this.committer,
      prepare,
    });

    // Refresh the resident read model so the write is immediately visible to reads.
    this.refreshModel();

    return {
      id: prepared.id,
      path: prepared.path,
      frontmatter: prepared.frontmatter,
      commit,
      candidates: prepared.candidates,
    };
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
