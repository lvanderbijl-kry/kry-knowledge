// kb — the local knowledge-base CLI (see docs/PLAN.md §7, Phase 1).
//
// Runs the corpus retrieval loop without a running service: read the records
// under a corpus directory, build the SQLite FTS index in memory, run a search,
// and print the tier-1 slice (pointers + summaries + matching index entries).
//
//   npm run kb -- search "how does a patient book" --repo kry-user --kind synthesis
//   npm run kb -- search "" --capability access-control --json
//
// The corpus directory defaults to $KB_CORPUS or ./corpus; override with
// --corpus <dir>. `runKb` returns an exit code and writes through injected sinks
// so it is testable without spawning a process.

import { pathToFileURL } from "node:url";
import { RecordStore } from "../corpus/RecordStore.js";
import { SqliteIndex } from "../search/SqliteIndex.js";
import { search, type SearchOptions, type SearchResult } from "../search/query.js";
import { RECORD_KINDS, type RecordKind } from "../corpus/schema.js";

const USAGE = `Usage: kb search "<query>" [options]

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

/** IO sinks, injectable so tests can capture output. */
export interface KbIO {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Build a record store for a corpus dir; injectable for tests. */
  readonly store?: (corpusDir: string) => Pick<RecordStore, "list">;
}

interface ParsedArgs {
  readonly command: string;
  readonly query: string;
  readonly options: SearchOptions;
  readonly corpus: string;
  readonly json: boolean;
}

/** Split a repeatable/comma-separated flag value into trimmed, non-empty parts. */
function splitValues(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

class ArgError extends Error {}

/** Parse `search <query> [flags]` into a structured request. Throws ArgError on misuse. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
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

/** Run the CLI. Returns a process exit code. */
export function runKb(argv: readonly string[], io: KbIO): number {
  let parsed: ParsedArgs;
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
