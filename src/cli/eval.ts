// eval — the retrieval go/no-go (see docs/PLAN.md §9 Phase 1).
//
// Imports both seed corpora in memory, builds the SQLite index, fires the fixed
// representative question set at it, and writes a pass/fail markdown report.
//
//   npm run eval                          # → docs/retrieval-eval.md
//   npm run eval -- --report -            # print to stdout instead
//   npm run eval -- --strict              # exit 1 if any question fails
//
// `runEval` returns an exit code and writes through injected sinks so it is
// testable without spawning a process.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SOURCE_CORPORA, type SourceCorpus } from "../import/sources.js";
import { importRecords } from "../import/importer.js";
import { SqliteIndex } from "../search/SqliteIndex.js";
import { evaluate } from "../eval/evaluate.js";
import { QUESTIONS } from "../eval/questions.js";
import { renderReport } from "../eval/report.js";
import { applyOverrides } from "./import.js";

const DEFAULT_REPORT = "docs/retrieval-eval.md";

const USAGE = `Usage: eval [options]

Imports the seed corpora, builds the index, runs the representative questions,
and writes a go/no-go report.

Options:
  --report <path>            report output path, or '-' for stdout (default: ${DEFAULT_REPORT})
  --children-research <dir>  override the children-research source dir ($KB_CHILDREN_RESEARCH_DIR)
  --tdg <dir>                override the kry-test-data-generator/knowledge source dir ($KB_TDG_DIR)
  --strict                   exit non-zero if any question fails
`;

export interface EvalIO {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Injected clock so tests get a stable report; defaults to now. */
  readonly now?: () => Date;
}

interface ParsedArgs {
  readonly reportPath: string;
  readonly overrides: Record<string, string>;
  readonly strict: boolean;
}

class ArgError extends Error {}

export function parseEvalArgs(argv: readonly string[]): ParsedArgs {
  let reportPath = DEFAULT_REPORT;
  let strict = false;
  const overrides: Record<string, string> = {};

  const take = (flag: string, next: string | undefined): string => {
    if (next === undefined) throw new ArgError(`${flag} requires a value`);
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--report":
        reportPath = take(arg, argv[++i]);
        break;
      case "--children-research":
        overrides["children-research"] = take(arg, argv[++i]);
        break;
      case "--tdg":
        overrides["kry-test-data-generator/knowledge"] = take(arg, argv[++i]);
        break;
      case "--strict":
        strict = true;
        break;
      default:
        throw new ArgError(`unknown flag: ${arg}`);
    }
  }
  return { reportPath, overrides, strict };
}

/** Run the eval. Returns a process exit code. */
export function runEval(argv: readonly string[], io: EvalIO): number {
  let parsed: ParsedArgs;
  try {
    parsed = parseEvalArgs(argv);
  } catch (err) {
    io.err(err instanceof ArgError ? err.message : String(err));
    io.err("");
    io.err(USAGE);
    return 2;
  }

  let imported;
  try {
    const corpora: readonly SourceCorpus[] = applyOverrides(SOURCE_CORPORA, parsed.overrides);
    imported = importRecords({ corpora });
  } catch (err) {
    io.err(`import failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const records = imported.imported.map((r) => r.record);
  const sources = new Map(imported.imported.map((r) => [r.record.frontmatter.id, r.source]));

  // Dir overrides never change corpus *names*, so classify against the defaults.
  const corpusNames = SOURCE_CORPORA.map((c) => c.name);
  const index = SqliteIndex.build(records);
  let evalReport;
  try {
    evalReport = evaluate(index, QUESTIONS, sources, corpusNames);
  } finally {
    index.close();
  }

  const generatedAt = (io.now?.() ?? new Date()).toISOString();
  const markdown = renderReport(imported, evalReport, generatedAt);

  if (parsed.reportPath === "-") {
    io.out(markdown);
  } else {
    fs.mkdirSync(path.dirname(path.resolve(parsed.reportPath)), { recursive: true });
    fs.writeFileSync(parsed.reportPath, markdown, "utf8");
    io.out(`Report written → ${parsed.reportPath}`);
  }

  const verdict = evalReport.failed === 0 ? "GO" : "REVIEW";
  io.out(`${verdict}: ${evalReport.passed}/${evalReport.results.length} questions passed.`);
  for (const r of evalReport.results.filter((r) => !r.pass)) {
    io.err(`  FAIL ${r.question.id} (${r.question.cls}): missing ${r.missing.join(", ")}`);
  }

  return parsed.strict && evalReport.failed > 0 ? 1 : 0;
}

function main(): void {
  process.exitCode = runEval(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
