// Proves that a test split, move or rename lost no test, and that a move changed
// nothing else:
//   node scripts/test-inventory.ts [--base <ref>] [--pure-move]
//     [--pair <base path>=<head path> [--symbol <name>]... [--test <title>]...
//       [--block "<function>: <first> .. <last>"]...]...
//     [paths or globs...]
// Compares the inventory (full test name plus outcome) at the base ref with the
// working tree. Give the old and the new paths when files were renamed or split.
// Each --pair is an ordered, two-sided comparison of a base file (at the base
// ref) with a head file (in the working tree): whitespace outside literals is
// ignored, an added `export` and added imports are tolerated and listed, and
// every other difference is reported. --symbol and --test after a --pair select
// the top-level declarations or test( titles of the base file that moved, so one
// base file can pair with several head files. --block selects statements inside
// a function instead: the body statements of <function> from the one starting
// with <first> to the one starting with <last>, compared with the head file that
// holds them; the code the function gained is its call site and is listed.
// --pure-move without pairs treats
// all scoped files at base and at head as one pair, each side in path order.
// --strip-types first strips the types of each .ts base and head file, for a
// typed copy of untyped code; runtime differences then are advisory, not a gate.
// A pair of production files needs no test path; the inventory is skipped when
// no test file is in scope.
// The final output line is RESULT: PASS (RESULT: PASS (N advisory) when N > 0
// advisories were listed), RESULT: FAIL (exit 1): <reasons>, or
// RESULT: ERROR (exit 2): <message>, so tail -1 retains the outcome.
import { parseArgs } from "node:util";
import { parseBlockSpec } from "./test-inventory-block.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";
import { runTestInventory } from "./test-inventory-run.ts";

const USAGE = `usage: node scripts/test-inventory.ts [--base <ref>] [--pure-move] [--strip-types] [--pair <base>=<head> [--symbol <name>]... [--test <title>]... [--block "<function>: <first> .. <last>"]...]... [paths or globs...]
  --base <ref>  ref to compare against (default origin/main)
  --pair <base path>=<head path>
                ordered, two-sided move proof of the base file at the base ref
                against the head file in the working tree; repeatable. Ignores
                whitespace outside literals, tolerates and lists an added
                "export" and added imports, and reports every other difference
                (reordered, removed or added statements, edited strings and
                import specifiers)
  --symbol <name>  with the preceding --pair: only this top-level declaration of
                the base file moved; repeatable
  --test <title>   with the preceding --pair: only this top-level test( of the
                base file moved; repeatable. A base test title in no head file
                or in more than one is reported
  --block "<function>: <first> .. <last>"
                with the preceding --pair: only the statements of the body of
                this top-level function, from the one that starts with <first>
                to the one that starts with <last> (source text, whitespace
                ignored; each must match one statement; no ".." is one
                statement), moved to the head file, which the block is compared
                with. What the function gained is its call site, listed as
                tolerated; any other token it lost is a difference. Repeatable
  --strip-types strip the types of every .ts base and head file (module.stripTypeScriptTypes,
                experimental) before the proof. A file with syntax that cannot
                be stripped (enum, parameter property) is a type strip error,
                reported apart from any diff. What then differs is advisory:
                listed, not a gate; "!" and "satisfies" are flagged
  --pure-move   without --pair, one pair of all scoped files at base and head,
                each side in path order
  no paths      compares the whole unit suite (a --pair alone scopes to its files)
  output ends with a RESULT line stating PASS, FAIL with reasons, or ERROR`;

function oneLineMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("; ");
}

// --symbol, --test and --block belong to the --pair before them.
function collectPairs(
  tokens: ReturnType<typeof parseArgs<ParseConfig>>["tokens"]
): PairSpec[] {
  const pairs: PairSpec[] = [];
  for (const token of tokens ?? []) {
    if (token.kind !== "option") continue;
    const value = String(token.value);
    if (token.name === "pair") {
      const at = value.indexOf("=");
      if (at <= 0 || at === value.length - 1) {
        throw new Error("--pair takes <base path>=<head path>");
      }
      pairs.push({
        base: value.slice(0, at),
        head: value.slice(at + 1),
        symbols: [],
        tests: [],
        blocks: [],
      });
    } else if (["symbol", "test", "block"].includes(token.name)) {
      const pair = pairs.at(-1);
      if (!pair) throw new Error(`--${token.name} must follow a --pair`);
      if (token.name === "block") pair.blocks.push(parseBlockSpec(value));
      else (token.name === "symbol" ? pair.symbols : pair.tests).push(value);
    }
  }
  return pairs;
}

const OPTIONS = {
  base: { type: "string", default: "origin/main" },
  "pure-move": { type: "boolean", default: false },
  "strip-types": { type: "boolean", default: false },
  pair: { type: "string", multiple: true },
  symbol: { type: "string", multiple: true },
  test: { type: "string", multiple: true },
  block: { type: "string", multiple: true },
  help: { type: "boolean", default: false },
} as const;
type ParseConfig = {
  options: typeof OPTIONS;
  tokens: true;
  allowPositionals: true;
};

function main(argv: string[]): number {
  let parsed;
  let pairs: PairSpec[];
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      tokens: true,
      options: OPTIONS,
    });
    pairs = collectPairs(parsed.tokens);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `${message}\n${USAGE}\nRESULT: ERROR (exit 2): ${oneLineMessage(error)}`
    );
    return 2;
  }
  if (parsed.values.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    const { exitCode, output } = runTestInventory({
      cwd: process.cwd(),
      baseRef: parsed.values.base,
      patterns: parsed.positionals,
      pureMove: parsed.values["pure-move"],
      stripTypes: parsed.values["strip-types"],
      pairs,
    });
    process.stdout.write(output);
    return exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `test-inventory: ${message}\nRESULT: ERROR (exit 2): ${oneLineMessage(error)}`
    );
    return 2;
  }
}

process.exitCode = main(process.argv.slice(2));
