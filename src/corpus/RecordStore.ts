// RecordStore — read/append access to the append-only record files under a local
// corpus directory (see docs/PLAN.md §4/§5).
//
// The write model is append-only: every contribution is a *new* file named by its
// id, so two writers never touch the same file (zero merge conflicts by
// construction). This store owns only the record files under `records/`; the
// derived manifest/indexes/views are (re)generated separately by `generators.ts`
// from the records this store lists.

import fs from "node:fs";
import path from "node:path";
import { CORPUS_LAYOUT, RECORD_EXT } from "./layout.js";
import {
  frontmatterSchema,
  parseRecord,
  serializeRecord,
  RecordParseError,
  type Citation,
  type Frontmatter,
  type KnowledgeRecord,
} from "./schema.js";
import type { Vocabulary } from "./Vocabulary.js";
import { monotonicUlidFactory, type UlidFactory } from "./ulid.js";

/**
 * The frontmatter a caller supplies when appending a record. The store owns the
 * `id` (it assigns a fresh ULID) and defaults the date fields and optional arrays,
 * so callers pass only what they know.
 */
export type RecordDraft = Omit<
  Frontmatter,
  "id" | "created" | "last_verified" | "aliases" | "citations"
> & {
  /** Defaults to today (UTC) when omitted. */
  readonly created?: string;
  /** Defaults to today (UTC) when omitted. */
  readonly last_verified?: string;
  readonly aliases?: readonly string[];
  readonly citations?: readonly Citation[];
};

export interface RecordStoreOptions {
  /** When supplied, appended records' concept/capability tags are validated against it. */
  readonly vocabulary?: Vocabulary;
  /** Clock for defaulting date fields; injectable for deterministic tests. Defaults to now. */
  readonly now?: () => Date;
  /** Id factory; injectable for deterministic tests. Defaults to a monotonic ULID factory. */
  readonly ulid?: UlidFactory;
}

/** `YYYY-MM-DD` in UTC — the ISO date shape the schema stores. */
function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * A local corpus directory's record files. Reads and parses existing records and
 * appends new ones with a freshly-assigned ULID id.
 */
export class RecordStore {
  private readonly recordsDir: string;
  private readonly vocabulary?: Vocabulary;
  private readonly now: () => Date;
  private readonly nextId: UlidFactory;

  constructor(
    private readonly root: string,
    opts: RecordStoreOptions = {},
  ) {
    this.recordsDir = path.join(root, CORPUS_LAYOUT.records);
    this.vocabulary = opts.vocabulary;
    this.now = opts.now ?? (() => new Date());
    this.nextId = opts.ulid ?? monotonicUlidFactory();
  }

  /** The corpus root this store operates on. */
  rootDir(): string {
    return this.root;
  }

  /** Absolute path of the file backing a record with the given id. */
  pathForId(id: string): string {
    return path.join(this.recordsDir, `${id}${RECORD_EXT}`);
  }

  /**
   * List every record, parsed and sorted by id (i.e. by creation time). Parsing is
   * structural only — tags are not re-validated against the vocabulary, so an
   * evolving glossary never makes an existing corpus unlistable. A malformed record
   * file surfaces its filename in the thrown {@link RecordParseError}.
   */
  list(): KnowledgeRecord[] {
    if (!fs.existsSync(this.recordsDir)) return [];
    const files = fs
      .readdirSync(this.recordsDir)
      .filter((name) => name.endsWith(RECORD_EXT))
      .sort();

    const records = files.map((name) => {
      const full = path.join(this.recordsDir, name);
      try {
        return parseRecord(fs.readFileSync(full, "utf8"));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new RecordParseError(`failed to parse record ${name}: ${message}`);
      }
    });

    return records.sort((a, b) => a.frontmatter.id.localeCompare(b.frontmatter.id));
  }

  /** Read a single record by id, or `undefined` if no such record file exists. */
  read(id: string): KnowledgeRecord | undefined {
    const full = this.pathForId(id);
    if (!fs.existsSync(full)) return undefined;
    return parseRecord(fs.readFileSync(full, "utf8"));
  }

  /**
   * Append a new record: assign a ULID id, default the date fields, validate the
   * full frontmatter (and — when a vocabulary is configured — its tags), then write
   * `records/<id>.md`. Returns the parsed, validated record.
   *
   * Throws {@link RecordParseError} on invalid frontmatter and
   * {@link import("./Vocabulary.js").VocabularyError} on an unknown concept/capability slug —
   * nothing is written in either case. Refuses to overwrite an existing file.
   */
  append(draft: RecordDraft, body: string): KnowledgeRecord {
    const today = toIsoDate(this.now());
    const frontmatter = {
      ...draft,
      // Store-owned fields come after `...draft` so they are authoritative: even a
      // `draft as any` carrying its own `id` can never override the generated ULID.
      id: this.nextId(),
      created: draft.created ?? today,
      last_verified: draft.last_verified ?? today,
      aliases: [...(draft.aliases ?? [])],
      citations: [...(draft.citations ?? [])],
    };

    // Validate the assembled frontmatter up front so we never write a malformed file.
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

    const record: KnowledgeRecord = { frontmatter: parsed.data, body };
    const full = this.pathForId(parsed.data.id);
    if (fs.existsSync(full)) {
      throw new RecordParseError(`record ${parsed.data.id} already exists`);
    }

    fs.mkdirSync(this.recordsDir, { recursive: true });
    // `wx` fails if the file appeared between the check and the write.
    fs.writeFileSync(full, serializeRecord(record), { encoding: "utf8", flag: "wx" });
    return record;
  }
}
