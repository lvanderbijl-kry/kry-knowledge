// import — seed the corpus by retrofitting frontmatter onto the two reference
// corpora, writing records + regenerated indexes, and verifying the SQLite index
// builds (see docs/PLAN.md §9 Phase 1).
//
//   npm run import                     # default source dirs → ./corpus
//   npm run import -- --out /tmp/kb     # write elsewhere
//   npm run import -- --children-research <dir> --tdg <dir>
//
// `runImport` returns an exit code and writes through injected sinks so it is
// testable without spawning a process.

import { pathToFileURL } from "node:url";
import { SOURCE_CORPORA, type SourceCorpus } from "../import/sources.js";
import { importRecords, writeCorpus } from "../import/importer.js";
import { SqliteIndex } from "../search/SqliteIndex.js";
import { search } from "../search/query.js";

const USAGE = `Usage: import [options]

Retrofits frontmatter onto the seed corpora, writes records + indexes, and
verifies the SQLite index builds.

Options:
  --out <dir>                target corpus root (default: $KB_CORPUS or ./corpus)
  --children-research <dir>  override the children-research source dir ($KB_CHILDREN_RESEARCH_DIR)
  --tdg <dir>                override the kry-test-data-generator/knowledge source dir ($KB_TDG_DIR)
`;

export interface ImportIO {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

interface ParsedArgs {
  readonly outDir: string;
  readonly overrides: Record<string, string>;
}

class ArgError extends Error {}

export function parseImportArgs(argv: readonly string[]): ParsedArgs {
  let outDir = process.env["KB_CORPUS"] ?? "./corpus";
  const overrides: Record<string, string> = {};

  const take = (flag: string, next: string | undefined): string => {
    if (next === undefined) throw new ArgError(`${flag} requires a value`);
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--out":
        outDir = take(arg, argv[++i]);
        break;
      case "--children-research":
        overrides["children-research"] = take(arg, argv[++i]);
        break;
      case "--tdg":
        overrides["kry-test-data-generator/knowledge"] = take(arg, argv[++i]);
        break;
      default:
        throw new ArgError(`unknown flag: ${arg}`);
    }
  }
  return { outDir, overrides };
}

/** Apply any `--children-research`/`--tdg` dir overrides to the default corpora. */
export function applyOverrides(
  corpora: readonly SourceCorpus[],
  overrides: Record<string, string>,
): SourceCorpus[] {
  return corpora.map((c) => (overrides[c.name] ? { ...c, dir: overrides[c.name] } : c));
}

/** Run the importer. Returns a process exit code. */
export function runImport(argv: readonly string[], io: ImportIO): number {
  let parsed: ParsedArgs;
  try {
    parsed = parseImportArgs(argv);
  } catch (err) {
    io.err(err instanceof ArgError ? err.message : String(err));
    io.err("");
    io.err(USAGE);
    return 2;
  }

  let result;
  try {
    const corpora = applyOverrides(SOURCE_CORPORA, parsed.overrides);
    result = importRecords({ corpora });
  } catch (err) {
    io.err(`import failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const records = result.imported.map((r) => r.record);
  writeCorpus(parsed.outDir, records);

  io.out(`Imported ${records.length} records → ${parsed.outDir}`);
  for (const s of result.stats) io.out(`  ${s.corpus}: ${s.files} files`);
  if (result.warnings.length > 0) {
    io.out(`  ${result.warnings.length} warning(s):`);
    for (const w of result.warnings) io.out(`    - ${w.source}: ${w.message}`);
  }

  // Verify the SQLite index builds over the freshly-imported corpus.
  const index = SqliteIndex.build(records);
  try {
    const probe = search(index, "patient", { limit: 1 });
    io.out(`SQLite index built: ${records.length} records indexed (probe "patient" → ${probe.total} hits).`);
  } finally {
    index.close();
  }
  return 0;
}

function main(): void {
  process.exitCode = runImport(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
