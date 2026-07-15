// kb — the local knowledge-base CLI (see docs/PLAN.md §7, Phase 1; work issue #64
// added `write`/`recompile` so the curate-knowledge skill can append records and
// regenerate pages against a corpus clone without the deployed service).
//
// Runs the corpus retrieval/write loop without a running service:
//
//   npm run kb -- search "how does a patient book" --repo kry-user --kind synthesis
//   npm run kb -- search "" --capability access-control --json
//   npm run kb -- write --corpus ./clone --author agent:curate --kind synthesis \
//     --title "..." --summary "..." --body "..." --repo kry-user --concept booking-flow
//   npm run kb -- recompile --corpus ./clone
//
// `write` and `recompile` are batchable and never commit/push per record: append
// many records, run one `recompile`, then commit/push yourself (or pass `--commit`
// to `write`/`recompile` to commit locally, once, after that call). They reuse the
// exact validation/stamping (`prepareWrite`) and regeneration (`generators.ts` /
// `curator.ts`) the deployed service uses — nothing here is a fork of that logic.
//
// The corpus directory defaults to $KB_CORPUS or ./corpus; override with
// --corpus <dir>. Every command returns an exit code and writes through injected
// sinks so it is testable without spawning a process.

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { RecordStore } from "../corpus/RecordStore.js";
import { Vocabulary } from "../corpus/Vocabulary.js";
import { regenerateCorpus } from "../corpus/generators.js";
import { regenerateCompiled } from "../corpus/curator.js";
import { DEFAULT_COMMITTER } from "../corpus/GitCorpus.js";
import { SqliteIndex } from "../search/SqliteIndex.js";
import { search, type SearchOptions, type SearchResult } from "../search/query.js";
import { RECORD_KINDS, type RecordKind } from "../corpus/schema.js";
import { ReadModel } from "../read/ReadModel.js";
import { prepareWrite, type WriteInput } from "../write/prepareWrite.js";
import { parseWriteInput } from "../write/WriteService.js";

const SEARCH_USAGE = `Usage: kb search "<query>" [options]

Options:
  --repo <name>          filter by repo        (repeatable / comma-separated)
  --concept <slug>       filter by concept     (repeatable / comma-separated)
  --capability <slug>    filter by capability  (repeatable / comma-separated)
  --kind <synthesis|evidence>   filter by record kind (repeatable / comma-separated)
  --trust <proposed|canonical>  filter by trust status
  --limit <n>            max pointers to print (default 20)
  --include-superseded   also show records that a newer record supersedes
  --corpus <dir>         corpus root (default: $KB_CORPUS or ./corpus)
  --json                 print the raw tier-1 slice as JSON
`;

const WRITE_USAGE = `Usage: kb write [options]

Append one record to a local corpus clone. Runs the same validation the
deployed service does: rejects PII, an unknown concept/capability slug, or an
email-shaped author; stamps the server-owned fields (id, trust,
created/last_verified, citation snapshots); and writes records/<ulid>.md.
Does NOT commit or push — batch many writes, run 'kb recompile' once, and
commit/push yourself (or pass --commit to commit locally, once, right after
this write).

Options:
  --corpus <dir>          corpus root (default: $KB_CORPUS or ./corpus)
  --author <id>           opaque author principal (default: $KB_AUTHOR); rejected if email-shaped
  --from <file>           JSON file with the draft (title/summary/body/repos/concepts/capabilities/kind/citations/aliases/supersedes)
  --title <text>
  --summary <text>
  --body <text>
  --body-file <file>      read the body from a file instead of --body
  --repo <name>           repeatable / comma-separated
  --concept <slug>        repeatable / comma-separated
  --capability <slug>     repeatable / comma-separated
  --alias <text>          repeatable / comma-separated
  --kind <synthesis|evidence>
  --supersedes <id>       id of the record this one replaces
  --no-vocabulary         skip controlled-vocabulary validation (default: validates against the bundled seed glossary)
  --no-candidates         skip dedup/supersede candidate search (faster in a tight batch loop)
  --recompile             regenerate the derived + compiled tiers right after this write
  --commit                'git add -A && git commit' the corpus locally after writing (never pushes)
  --as-of <date>          reference "today" (YYYY-MM-DD) for --recompile/candidate staleness (default: today, UTC)
  --json                  print the result as JSON
  --from and individual field flags may be combined: flags override the file's fields.
`;

const RECOMPILE_USAGE = `Usage: kb recompile [options]

Regenerate the derived tier (manifest, reverse indexes, aggregate views) and
the compiled tier (L1/L2/L3) from the records under a corpus clone.
Deterministic and idempotent: re-running over an unchanged record set
reproduces byte-identical files, so running it after several 'kb write' calls
is equivalent to the service's per-write recompile.

Options:
  --corpus <dir>    corpus root (default: $KB_CORPUS or ./corpus)
  --as-of <date>    reference "today" (YYYY-MM-DD) for staleness (default: today, UTC)
  --commit          'git add -A && git commit' the corpus locally afterwards (never pushes)
  --json            print a summary as JSON
`;

const USAGE = `Usage: kb <search|write|recompile> [options]

${SEARCH_USAGE}
${WRITE_USAGE}
${RECOMPILE_USAGE}`;

/** IO sinks, injectable so tests can capture output. */
export interface KbIO {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Build a record store for a corpus dir; injectable for tests. */
  readonly store?: (corpusDir: string) => Pick<RecordStore, "list">;
}

class ArgError extends Error {}

/** ISO calendar date, `YYYY-MM-DD` — matches the shape the schema/curator expect. */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** `YYYY-MM-DD` in UTC — the default reference "today" for --as-of. */
function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function requireIsoDate(flag: string, value: string): string {
  if (!ISO_DATE_RE.test(value)) {
    throw new ArgError(`${flag} expects an ISO date (YYYY-MM-DD), got ${value}`);
  }
  return value;
}

/** Split a repeatable/comma-separated flag value into trimmed, non-empty parts. */
function splitValues(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * `git add -A && git commit` in `corpus`, under the service's non-PII identity.
 * Never pushes. A no-op (not an error) when there's nothing staged — recompile
 * is deterministic, so re-running `--commit` against an unchanged corpus is a
 * valid, idempotent call rather than a failure.
 */
function commitLocal(corpus: string, message: string): void {
  execFileSync("git", ["add", "-A"], { cwd: corpus, stdio: "pipe" });
  const staged = execFileSync("git", ["diff", "--cached", "--name-only"], {
    cwd: corpus,
    encoding: "utf8",
  });
  if (staged.trim().length === 0) {
    return;
  }
  execFileSync(
    "git",
    [
      "-c",
      `user.name=${DEFAULT_COMMITTER.name}`,
      "-c",
      `user.email=${DEFAULT_COMMITTER.email}`,
      "commit",
      "-m",
      message,
    ],
    { cwd: corpus, stdio: "pipe" },
  );
}

// ── search ────────────────────────────────────────────────────────────────────

interface SearchArgs {
  readonly command: "search";
  readonly query: string;
  readonly options: SearchOptions;
  readonly corpus: string;
  readonly json: boolean;
}

/** Parse `search <query> [flags]` into a structured request. Throws ArgError on misuse. */
export function parseArgs(argv: readonly string[]): SearchArgs {
  const [command, ...rest] = argv;
  if (command !== "search") {
    throw new ArgError(`unknown command: ${command ?? "(none)"}`);
  }

  const repos: string[] = [];
  const concepts: string[] = [];
  const capabilities: string[] = [];
  const kinds: RecordKind[] = [];
  const trusts: string[] = [];
  let limit: number | undefined;
  let includeSuperseded = false;
  let corpus = process.env["KB_CORPUS"] ?? "./corpus";
  let json = false;
  const positional: string[] = [];

  const takeValue = (flag: string, next: string | undefined): string => {
    if (next === undefined) throw new ArgError(`${flag} requires a value`);
    return next;
  };

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    switch (arg) {
      case "--repo":
        repos.push(...splitValues(takeValue(arg, rest[++i])));
        break;
      case "--concept":
        concepts.push(...splitValues(takeValue(arg, rest[++i])));
        break;
      case "--capability":
        capabilities.push(...splitValues(takeValue(arg, rest[++i])));
        break;
      case "--kind":
        for (const raw of splitValues(takeValue(arg, rest[++i]))) {
          // The record schema only permits synthesis|evidence; normalise case and
          // reject anything else so a typo fails clearly instead of matching nothing.
          const kind = raw.toLowerCase();
          if (!(RECORD_KINDS as readonly string[]).includes(kind)) {
            throw new ArgError(`--kind expects 'synthesis' or 'evidence', got ${raw}`);
          }
          kinds.push(kind as RecordKind);
        }
        break;
      case "--trust":
        for (const raw of splitValues(takeValue(arg, rest[++i]))) {
          // The record schema only permits proposed|canonical; normalise case
          // and reject anything else so a typo fails clearly, not silently.
          const trust = raw.toLowerCase();
          if (trust !== "proposed" && trust !== "canonical") {
            throw new ArgError(`--trust expects 'proposed' or 'canonical', got ${raw}`);
          }
          trusts.push(trust);
        }
        break;
      case "--limit": {
        const raw = takeValue(arg, rest[++i]);
        limit = Number(raw);
        if (!Number.isInteger(limit) || limit <= 0) {
          throw new ArgError(`--limit expects a positive integer, got ${raw}`);
        }
        break;
      }
      case "--include-superseded":
        includeSuperseded = true;
        break;
      case "--corpus":
        corpus = takeValue(arg, rest[++i]);
        break;
      case "--json":
        json = true;
        break;
      default:
        if (arg.startsWith("--")) throw new ArgError(`unknown flag: ${arg}`);
        positional.push(arg);
    }
  }

  const options: {
    repos?: string[];
    concepts?: string[];
    capabilities?: string[];
    kind?: RecordKind[];
    trust?: string[];
    limit?: number;
    includeSuperseded?: boolean;
  } = {};
  if (repos.length) options.repos = repos;
  if (concepts.length) options.concepts = concepts;
  if (capabilities.length) options.capabilities = capabilities;
  if (kinds.length) options.kind = kinds;
  if (trusts.length) options.trust = trusts;
  if (limit !== undefined) options.limit = limit;
  if (includeSuperseded) options.includeSuperseded = true;

  return { command, query: positional.join(" "), options, corpus, json };
}

/** Render a tier-1 slice as human-readable text. */
export function formatResult(result: SearchResult): string {
  const lines: string[] = [];
  // `match` is null both for a whole-corpus listing and a filter-only query, so
  // a "(all records)" label would misdescribe the filtered case — use a neutral
  // "(no query)" that is accurate whenever there is no free-text match.
  const scope = result.match ? `"${result.query}"` : "(no query)";
  const noun = result.total === 1 ? "record matches" : "records match";
  lines.push(`${result.total} ${noun} ${scope}`);
  lines.push("");

  if (result.pointers.length === 0) {
    lines.push("  (no matches)");
  }
  for (const p of result.pointers) {
    // bm25 is negative (more negative = more relevant); normalise a rounded -0.00.
    const score = p.score === null ? null : p.score.toFixed(2).replace(/^-0\.00$/, "0.00");
    const rank = score === null ? "" : `  ·  bm25 ${score}`;
    // `supersedes` is non-null on any record that replaced an older one — this
    // includes the live head of a chain shown in default search, not only
    // superseded records surfaced under --include-superseded. Mark it either way
    // so the lineage reads clearly.
    const supersedesTag = p.supersedes ? "  ·  supersedes " + p.supersedes : "";
    lines.push(`• ${p.title}  [${p.kind} · ${p.trust}]${rank}${supersedesTag}`);
    lines.push(`    ${p.summary}`);
    lines.push(`    ${p.id}  —  ${p.path}`);
    const tags = [
      p.repos.length ? `repos: ${p.repos.join(", ")}` : "",
      p.concepts.length ? `concepts: ${p.concepts.join(", ")}` : "",
      p.capabilities.length ? `capabilities: ${p.capabilities.join(", ")}` : "",
    ].filter(Boolean);
    if (tags.length) lines.push(`    ${tags.join("  |  ")}`);
    // Co-located live claims — other results sharing a repo *and* a concept.
    if (p.coLocated.length) lines.push(`    ↔ also claims here: ${p.coLocated.join(", ")}`);
    lines.push("");
  }

  const renderFacet = (label: string, counts: Record<string, number>) => {
    const entries = Object.entries(counts);
    if (entries.length === 0) return;
    lines.push(`${label}: ${entries.map(([value, n]) => `${value} (${n})`).join(", ")}`);
  };
  const hasFacets =
    Object.keys(result.facets.repos).length ||
    Object.keys(result.facets.concepts).length ||
    Object.keys(result.facets.capabilities).length;
  if (hasFacets) {
    lines.push("Matching index entries");
    renderFacet("  repos", result.facets.repos);
    renderFacet("  concepts", result.facets.concepts);
    renderFacet("  capabilities", result.facets.capabilities);
  }

  return lines.join("\n");
}

function runSearch(argv: readonly string[], io: KbIO): number {
  let parsed: SearchArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    io.err(err instanceof ArgError ? err.message : String(err));
    io.err("");
    io.err(USAGE);
    return 2;
  }

  const store = io.store ? io.store(parsed.corpus) : new RecordStore(parsed.corpus);
  const index = SqliteIndex.build(store.list());
  try {
    const result = search(index, parsed.query, parsed.options);
    io.out(parsed.json ? JSON.stringify(result, null, 2) : formatResult(result));
    return 0;
  } finally {
    index.close();
  }
}

// ── write ─────────────────────────────────────────────────────────────────────

interface WriteArgs {
  readonly command: "write";
  readonly corpus: string;
  readonly author: string;
  /** The draft, as an untrusted shape ready for `parseWriteInput`. */
  readonly draftRaw: Record<string, unknown>;
  readonly useVocabulary: boolean;
  readonly computeCandidates: boolean;
  readonly recompile: boolean;
  readonly commit: boolean;
  readonly asOf: string;
  readonly json: boolean;
}

function readDraftFile(filePath: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new ArgError(`--from ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ArgError(`--from ${filePath} must contain a JSON object`);
  }
  return raw as Record<string, unknown>;
}

/** Parse `write [flags]` into a request. Throws ArgError on misuse. */
export function parseWriteArgs(argv: readonly string[]): WriteArgs {
  const [command, ...rest] = argv;
  if (command !== "write") {
    throw new ArgError(`unknown command: ${command ?? "(none)"}`);
  }

  let corpus = process.env["KB_CORPUS"] ?? "./corpus";
  let author = process.env["KB_AUTHOR"];
  let fromFile: string | undefined;
  let bodyFile: string | undefined;
  const overlay: Record<string, unknown> = {};
  const repos: string[] = [];
  const concepts: string[] = [];
  const capabilities: string[] = [];
  const aliases: string[] = [];
  let useVocabulary = true;
  let computeCandidates = true;
  let recompile = false;
  let commit = false;
  let asOf: string | undefined;
  let json = false;

  const takeValue = (flag: string, next: string | undefined): string => {
    if (next === undefined) throw new ArgError(`${flag} requires a value`);
    return next;
  };

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    switch (arg) {
      case "--corpus":
        corpus = takeValue(arg, rest[++i]);
        break;
      case "--author":
        author = takeValue(arg, rest[++i]);
        break;
      case "--from":
        fromFile = takeValue(arg, rest[++i]);
        break;
      case "--title":
        overlay["title"] = takeValue(arg, rest[++i]);
        break;
      case "--summary":
        overlay["summary"] = takeValue(arg, rest[++i]);
        break;
      case "--body":
        overlay["body"] = takeValue(arg, rest[++i]);
        break;
      case "--body-file":
        bodyFile = takeValue(arg, rest[++i]);
        break;
      case "--repo":
        repos.push(...splitValues(takeValue(arg, rest[++i])));
        break;
      case "--concept":
        concepts.push(...splitValues(takeValue(arg, rest[++i])));
        break;
      case "--capability":
        capabilities.push(...splitValues(takeValue(arg, rest[++i])));
        break;
      case "--alias":
        aliases.push(...splitValues(takeValue(arg, rest[++i])));
        break;
      case "--kind":
        overlay["kind"] = takeValue(arg, rest[++i]);
        break;
      case "--supersedes":
        overlay["supersedes"] = takeValue(arg, rest[++i]);
        break;
      case "--no-vocabulary":
        useVocabulary = false;
        break;
      case "--no-candidates":
        computeCandidates = false;
        break;
      case "--recompile":
        recompile = true;
        break;
      case "--commit":
        commit = true;
        break;
      case "--as-of":
        asOf = requireIsoDate(arg, takeValue(arg, rest[++i]));
        break;
      case "--json":
        json = true;
        break;
      default:
        throw new ArgError(`unknown flag: ${arg}`);
    }
  }

  if (bodyFile !== undefined) {
    if (overlay["body"] !== undefined) {
      throw new ArgError("pass either --body or --body-file, not both");
    }
    try {
      overlay["body"] = fs.readFileSync(bodyFile, "utf8");
    } catch (err) {
      throw new ArgError(`--body-file ${bodyFile}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (repos.length) overlay["repos"] = repos;
  if (concepts.length) overlay["concepts"] = concepts;
  if (capabilities.length) overlay["capabilities"] = capabilities;
  if (aliases.length) overlay["aliases"] = aliases;

  const fileDraft = fromFile !== undefined ? readDraftFile(fromFile) : {};
  const draftRaw = { ...fileDraft, ...overlay };

  if (!author) {
    throw new ArgError("--author is required (or set $KB_AUTHOR)");
  }

  return {
    command,
    corpus,
    author,
    draftRaw,
    useVocabulary,
    computeCandidates,
    recompile,
    commit,
    asOf: asOf ?? todayIso(),
    json,
  };
}

function runWrite(argv: readonly string[], io: KbIO): number {
  let parsed: WriteArgs;
  try {
    parsed = parseWriteArgs(argv);
  } catch (err) {
    io.err(err instanceof ArgError ? err.message : String(err));
    io.err("");
    io.err(USAGE);
    return 2;
  }

  let input: WriteInput;
  try {
    input = parseWriteInput(parsed.draftRaw);
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }

  let model: ReadModel | undefined;
  try {
    const vocabulary = parsed.useVocabulary ? Vocabulary.loadSeed() : undefined;
    if (parsed.computeCandidates) {
      model = ReadModel.build(new RecordStore(parsed.corpus).list(), { asOf: parsed.asOf });
    }

    const prepared = prepareWrite(input, { author: parsed.author }, { vocabulary, model });

    const absPath = path.join(parsed.corpus, prepared.path);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, prepared.markdown, "utf8");

    if (parsed.recompile) {
      regenerateCorpus(parsed.corpus);
      regenerateCompiled(parsed.corpus, { asOf: parsed.asOf });
    }
    if (parsed.commit) {
      commitLocal(parsed.corpus, `Append record ${prepared.id}\n\n${prepared.frontmatter.title}`);
    }

    if (parsed.json) {
      io.out(
        JSON.stringify(
          { id: prepared.id, path: prepared.path, candidates: prepared.candidates },
          null,
          2,
        ),
      );
    } else {
      io.out(`Appended ${prepared.id} → ${prepared.path}`);
      if (prepared.candidates.length > 0) {
        io.out(`${prepared.candidates.length} similar record(s):`);
        for (const c of prepared.candidates) {
          io.out(`  ${c.id}  ${c.title}  (similarity ${c.similarity.toFixed(2)})`);
        }
      }
      if (parsed.recompile) io.out("Recompiled derived + compiled tiers.");
      if (parsed.commit) io.out("Committed locally (not pushed).");
    }
    return 0;
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    model?.close();
  }
}

// ── recompile ─────────────────────────────────────────────────────────────────

interface RecompileArgs {
  readonly command: "recompile";
  readonly corpus: string;
  readonly asOf: string;
  readonly commit: boolean;
  readonly json: boolean;
}

/** Parse `recompile [flags]` into a request. Throws ArgError on misuse. */
export function parseRecompileArgs(argv: readonly string[]): RecompileArgs {
  const [command, ...rest] = argv;
  if (command !== "recompile") {
    throw new ArgError(`unknown command: ${command ?? "(none)"}`);
  }

  let corpus = process.env["KB_CORPUS"] ?? "./corpus";
  let asOf: string | undefined;
  let commit = false;
  let json = false;

  const takeValue = (flag: string, next: string | undefined): string => {
    if (next === undefined) throw new ArgError(`${flag} requires a value`);
    return next;
  };

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    switch (arg) {
      case "--corpus":
        corpus = takeValue(arg, rest[++i]);
        break;
      case "--as-of":
        asOf = requireIsoDate(arg, takeValue(arg, rest[++i]));
        break;
      case "--commit":
        commit = true;
        break;
      case "--json":
        json = true;
        break;
      default:
        throw new ArgError(`unknown flag: ${arg}`);
    }
  }

  return { command, corpus, asOf: asOf ?? todayIso(), commit, json };
}

function runRecompile(argv: readonly string[], io: KbIO): number {
  let parsed: RecompileArgs;
  try {
    parsed = parseRecompileArgs(argv);
  } catch (err) {
    io.err(err instanceof ArgError ? err.message : String(err));
    io.err("");
    io.err(USAGE);
    return 2;
  }

  try {
    const artifacts = regenerateCorpus(parsed.corpus);
    const compiled = regenerateCompiled(parsed.corpus, { asOf: parsed.asOf });
    if (parsed.commit) {
      commitLocal(parsed.corpus, "Recompile derived + compiled tiers");
    }

    if (parsed.json) {
      io.out(
        JSON.stringify(
          {
            corpus: parsed.corpus,
            asOf: parsed.asOf,
            artifacts: artifacts.length,
            compiled: compiled.length,
          },
          null,
          2,
        ),
      );
    } else {
      io.out(
        `Recompiled ${parsed.corpus}: ${artifacts.length} derived file(s), ${compiled.length} compiled page(s) (as_of ${parsed.asOf}).`,
      );
      if (parsed.commit) io.out("Committed locally (not pushed).");
    }
    return 0;
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

// ── dispatch ──────────────────────────────────────────────────────────────────

/** Run the CLI. Returns a process exit code. */
export function runKb(argv: readonly string[], io: KbIO): number {
  const [command] = argv;
  switch (command) {
    case "search":
      return runSearch(argv, io);
    case "write":
      return runWrite(argv, io);
    case "recompile":
      return runRecompile(argv, io);
    default:
      io.err(`unknown command: ${command ?? "(none)"}`);
      io.err("");
      io.err(USAGE);
      return 2;
  }
}

function main(): void {
  const code = runKb(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
  process.exitCode = code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
