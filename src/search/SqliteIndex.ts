// SqliteIndex — the in-container search index over the corpus (see docs/PLAN.md §4).
//
// It holds two things, both derived purely from record frontmatter + body:
//   • an FTS5 virtual table over the free-text columns (title, summary, body,
//     aliases) for keyword search, and
//   • a metadata table (+ a normalised tag table) for structured filtering by
//     repo / concept / capability / kind / trust.
//
// The index is disposable — it is rebuilt from the corpus at boot and updated
// incrementally as records are appended (`add`), so it never holds state the
// record files don't. It stores only what a *tier-1 slice* needs (id, path,
// summary, tags); the read side (`query.ts`) returns pointers + summaries, never
// full bodies, so the body lives in FTS purely to be searchable, never returned.
//
// Uses the built-in `node:sqlite` (no native dependency, no install scripts).
// `node:sqlite` is stable on Node 24+; on Node 22 it requires the
// `--experimental-sqlite` flag, which the `test`/`kb` npm scripts pass.

import { DatabaseSync } from "node:sqlite";
import { CORPUS_LAYOUT, RECORD_EXT } from "../corpus/layout.js";
import type { KnowledgeRecord } from "../corpus/schema.js";

/** The kinds of tag stored in the `record_tags` table — the filterable facets. */
export type TagKind = "repo" | "concept" | "capability";

/** Corpus-relative POSIX path of the record file backing an id. */
export function recordPath(id: string): string {
  return `${CORPUS_LAYOUT.records}/${id}${RECORD_EXT}`;
}

// bm25 column weights, in FTS column order (title, summary, body, aliases). Title
// and aliases are the highest-signal match locations, so they outweigh a body hit.
export const BM25_WEIGHTS = { title: 10, summary: 5, body: 1, aliases: 8 } as const;

// `IF NOT EXISTS` throughout so opening an existing on-disk index (the persisted
// case the constructor advertises) is a no-op rather than a "table already
// exists" error.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS records (
  rowid      INTEGER PRIMARY KEY,
  id         TEXT    NOT NULL UNIQUE,
  path       TEXT    NOT NULL,
  title      TEXT    NOT NULL,
  summary    TEXT    NOT NULL,
  kind       TEXT    NOT NULL,
  trust      TEXT    NOT NULL,
  -- id this record supersedes, or NULL. The read side excludes records that some
  -- other record supersedes (see query.ts / corpus/supersede.ts).
  supersedes TEXT
);
-- Look up "is this id superseded by anyone?" — the exclusion predicate's join key.
CREATE INDEX IF NOT EXISTS idx_records_supersedes ON records (supersedes);

CREATE TABLE IF NOT EXISTS record_tags (
  record_rowid INTEGER NOT NULL,
  kind         TEXT    NOT NULL,
  value        TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_record_tags ON record_tags (kind, value);
CREATE INDEX IF NOT EXISTS idx_record_tags_rowid ON record_tags (record_rowid);

CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5 (
  title, summary, body, aliases,
  tokenize = 'unicode61'
);
`;

/**
 * An SQLite FTS5 + metadata index over a corpus. Construct it (in memory by
 * default, or backed by a file), then populate with {@link add}/{@link addAll}.
 * The read side lives in `query.ts`, which reads through {@link connection}.
 */
export class SqliteIndex {
  private readonly db: DatabaseSync;

  /**
   * @param location SQLite database location. Defaults to `:memory:` — the index
   *   is disposable and normally rebuilt from the corpus, so an in-memory index
   *   is the common case (CLI, tests). Pass a path to persist it.
   */
  constructor(location = ":memory:") {
    this.db = new DatabaseSync(location);
    this.db.exec(SCHEMA);
  }

  /** Build a fresh in-memory index over the given records. */
  static build(records: Iterable<KnowledgeRecord>): SqliteIndex {
    const index = new SqliteIndex();
    index.addAll(records);
    return index;
  }

  /** The underlying connection — the read side (`query.ts`) queries through this. */
  get connection(): DatabaseSync {
    return this.db;
  }

  /**
   * Insert or replace a single record — the incremental-update path taken when a
   * new record is appended to the corpus. Idempotent: re-adding the same id
   * replaces its rows, so a full rebuild and an incremental stream converge on
   * the same index.
   */
  add(record: KnowledgeRecord): void {
    const fm = record.frontmatter;

    const existing = this.selectRowid.get(fm.id) as { rowid: number } | undefined;
    if (existing) {
      this.deleteFts.run(existing.rowid);
      this.deleteTags.run(existing.rowid);
      this.deleteRecord.run(existing.rowid);
    }

    const info = this.insertRecord.run(
      fm.id,
      recordPath(fm.id),
      fm.title,
      fm.summary,
      fm.kind,
      fm.trust,
      fm.supersedes ?? null,
    );
    const rowid = Number(info.lastInsertRowid);

    this.insertFts.run(rowid, fm.title, fm.summary, record.body, fm.aliases.join(" "));

    for (const [kind, values] of [
      ["repo", fm.repos],
      ["concept", fm.concepts],
      ["capability", fm.capabilities],
    ] as const) {
      // Distinct values only — a duplicated tag must not skew filter/facet counts.
      for (const value of new Set(values)) {
        this.insertTag.run(rowid, kind, value);
      }
    }
  }

  /**
   * Add many records. Wrapped in a single transaction so a boot-time rebuild
   * over the whole corpus commits once rather than autocommitting per record —
   * far less write amplification. Rolls back on error to leave a clean index.
   */
  addAll(records: Iterable<KnowledgeRecord>): void {
    this.db.exec("BEGIN");
    try {
      for (const record of records) this.add(record);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Close the underlying database. */
  close(): void {
    this.db.close();
  }

  // Prepared statements — compiled lazily on first use and cached for the life of
  // the connection (each getter memoises into a same-named private field).
  #selectRowid?: ReturnType<DatabaseSync["prepare"]>;
  #insertRecord?: ReturnType<DatabaseSync["prepare"]>;
  #insertFts?: ReturnType<DatabaseSync["prepare"]>;
  #insertTag?: ReturnType<DatabaseSync["prepare"]>;
  #deleteRecord?: ReturnType<DatabaseSync["prepare"]>;
  #deleteTags?: ReturnType<DatabaseSync["prepare"]>;
  #deleteFts?: ReturnType<DatabaseSync["prepare"]>;

  private get selectRowid() {
    return (this.#selectRowid ??= this.db.prepare("SELECT rowid FROM records WHERE id = ?"));
  }
  private get insertRecord() {
    return (this.#insertRecord ??= this.db.prepare(
      "INSERT INTO records (id, path, title, summary, kind, trust, supersedes) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ));
  }
  private get insertFts() {
    return (this.#insertFts ??= this.db.prepare(
      "INSERT INTO records_fts (rowid, title, summary, body, aliases) VALUES (?, ?, ?, ?, ?)",
    ));
  }
  private get insertTag() {
    return (this.#insertTag ??= this.db.prepare(
      "INSERT INTO record_tags (record_rowid, kind, value) VALUES (?, ?, ?)",
    ));
  }
  private get deleteRecord() {
    return (this.#deleteRecord ??= this.db.prepare("DELETE FROM records WHERE rowid = ?"));
  }
  private get deleteTags() {
    return (this.#deleteTags ??= this.db.prepare("DELETE FROM record_tags WHERE record_rowid = ?"));
  }
  private get deleteFts() {
    return (this.#deleteFts ??= this.db.prepare("DELETE FROM records_fts WHERE rowid = ?"));
  }
}
