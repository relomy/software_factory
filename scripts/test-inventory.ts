// Proves that a test split, move or rename lost no test, and that a move changed
// nothing else:
//   node scripts/test-inventory.ts [--base <ref>] [--pure-move]
//     [--pair <base path>=<head path> [--symbol <name>]... [--test <title>]...
//       [--block "<function>: <first> .. <last>" [--rename <from>=<to>]...]...]...
//     [paths or globs...]
// Compares the inventory (full test name plus outcome) at the base ref with the
// working tree. Give the old and the new paths when files were renamed or split.
// Each --pair is an ordered, two-sided comparison of a base file (at the base
// ref) with a head file (in the working tree): whitespace outside literals is
// ignored, an added `export` and added imports are tolerated and listed, and
// every other difference is reported. --symbol and --test after a --pair select
// the top-level declarations or test( titles of the base file that moved, so one
// base file can pair with several head files. --symbol <Class>.<method> selects
// one method of a top-level class, moved into a head function of the same name
// that adds one leading parameter (--rename this=runner); the class keeps a
// wrapper, whose body is one `return fn(this, ...)`. --block selects statements inside
// a function instead: the body statements of <function> from the one starting
// with <first> to the one starting with <last>, compared with the head function
// that holds them. For a block every difference fails, with or without
// --strip-types, except a --rename <from>=<to> the author declared; the block's
// place in the source function must hold exactly one statement that calls the
// extracted function, and nothing else in either function may change.
// "<function> > try: <first> .. <last>" selects the same run inside the body of
// the function's one try statement ("> finally": its finally clause; "> try > try",
// "> try > catch", "> try > finally": a clause of the one try directly inside that
// body); the rest of the try statements and the statements around the block must
// stay unchanged ("> try[N]", "> try[N] > catch" and "> try[N] > finally" pick the Nth of
// several try statements; a method also takes "> catch"), and a call site that returns
// (or awaits) must do so exactly where the block's last statement did, except that
// a block ending in a try and catch whose every path returns or throws (or loops
// forever without a break) takes `return await <call>`.
// --drop-wrapper <Class>.<method> after a --pair deletes a class wrapper at head:
// the method must be exactly `return fn(this, ...)` at the base ref, every
// `this.<method>(args)` of the moved selections of the same base file must read
// `<method>(runner, args)`, and no other reference to the member may remain.
// --drop-method <Class>.<method> after a --pair moves a method with a full body to
// the pair's head file as --symbol does, but the class keeps no wrapper: the
// method is gone at head, and every `this.<method>(args)` of the moved selections
// reads `<method>(runner, args)`, as for --drop-wrapper.
// --into-existing after a --pair with --symbol or --test: the head file exists
// at the base ref. Each pair into it is compared with the statements it
// claims there, and the rest of the head file with itself at the base ref,
// which may only add imports and drop the import of a symbol that moved in.
// --advisory-rest after a --pair with --symbol or --test: the moved selections are
// proved as before, but every difference in the rest of the base file (the
// remainder) is listed as an advisory instead of failing, for a move that lands
// beside an unrelated edit of the same file. --no-advisory makes them fail again.
// --preflight reads the base ref only, before any head file exists: for the same
// --pair, --symbol, --test, --block, --drop-wrapper and --drop-method options it
// reports per selection whether it resolves, whether its flags fit its shape and
// its line count, with the total; exit 1 when any selection is invalid.
// --no-advisory turns every advisory into a failure (RESULT: FAIL (exit 1): N advisory).
// With at least one advisory, a line `advisory by kind: 7 <label>, 4 <label>` comes
// directly before RESULT: the count of each finding label, highest first and then by
// label, over every pair and past the listing cut-off, adding up to the RESULT count.
// It prints with --summary and on a failing run; paste it into the PR body as printed.
// --summary leaves the source lines of tolerated findings out of each pair's
// block; their counts, advisories, differences and the RESULT line are unchanged.
// The full output is the default; a PR body may use --summary output when the
// full proof is long, because tolerated findings are by definition passing.
// --pure-move without pairs treats all scoped files at base and at head as one pair, each side in path order.
// --strip-types first strips the types of each .ts base and head file, for a
// typed copy of untyped code; runtime differences then are advisory, not a gate,
// except inside a moved class method or constructor or a moved top-level
// function, where they fail.
// A pair of production files needs no test path; the inventory is skipped when
// no test file is in scope.
// The final output line is RESULT: PASS (RESULT: PASS (N advisory) when N > 0
// advisories were listed), RESULT: FAIL (exit 1): <reasons>, or
// RESULT: ERROR (exit 2): <message>, so tail -1 retains the outcome.
import { parseArgs } from "node:util";
import { parseBlockSpec, parseSubstitution } from "./test-inventory-block.ts";
import { isMethodSymbol } from "./test-inventory-method.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";
import { runPreflight } from "./test-inventory-preflight.ts";
import { runTestInventory } from "./test-inventory-run.ts";
import { USAGE } from "./test-inventory-usage.ts";
import { errorMessageText } from "../coordinator/error-output.ts";

function oneLineMessage(error: unknown): string {
  const message = errorMessageText(error);
  return message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("; ");
}

// --symbol, --test, --block and --into-existing belong to the --pair before them.
function collectPairs(
  tokens: ReturnType<typeof parseArgs<ParseConfig>>["tokens"],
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
        renames: [],
      });
    } else if (
      [
        "symbol",
        "test",
        "block",
        "rename",
        "drop-wrapper",
        "drop-method",
        "into-existing",
        "advisory-rest",
      ].includes(token.name)
    ) {
      const pair = pairs.at(-1);
      if (!pair) throw new Error(`--${token.name} must follow a --pair`);
      if (token.name === "block") pair.blocks.push(parseBlockSpec(value));
      else if (token.name === "rename") {
        pair.renames.push(parseSubstitution(value));
      } else if (token.name === "drop-wrapper") {
        pair.dropWrappers = [...(pair.dropWrappers ?? []), value];
      } else if (token.name === "drop-method") {
        if (!/^[\w$]+\.(?!constructor$)[\w$]+$/.test(value)) {
          throw new Error(`--drop-method ${value}: takes <Class>.<method>`);
        }
        // The method moves like a --symbol; the class keeps no wrapper.
        pair.dropMethods = [...(pair.dropMethods ?? []), value];
        pair.symbols.push(value);
      } else if (token.name === "into-existing") pair.intoExisting = true;
      else if (token.name === "advisory-rest") pair.advisoryRest = true;
      else (token.name === "symbol" ? pair.symbols : pair.tests).push(value);
    }
  }
  for (const pair of pairs) {
    const methods = pair.symbols.some(isMethodSymbol);
    if (pair.renames.length > 0 && pair.blocks.length === 0 && !methods) {
      throw new Error(
        "--rename needs a --block on the same --pair (or a --symbol <Class>.<method>)",
      );
    }
  }
  return pairs;
}

const OPTIONS = {
  base: { type: "string", default: "origin/main" },
  "pure-move": { type: "boolean", default: false },
  "strip-types": { type: "boolean", default: false },
  summary: { type: "boolean", default: false },
  "no-advisory": { type: "boolean", default: false },
  pair: { type: "string", multiple: true },
  symbol: { type: "string", multiple: true },
  test: { type: "string", multiple: true },
  block: { type: "string", multiple: true },
  rename: { type: "string", multiple: true },
  "drop-wrapper": { type: "string", multiple: true },
  "drop-method": { type: "string", multiple: true },
  "into-existing": { type: "boolean", multiple: true },
  "advisory-rest": { type: "boolean", multiple: true },
  preflight: { type: "boolean", default: false },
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
    const message = errorMessageText(error);
    console.error(
      `${message}\n${USAGE}\nRESULT: ERROR (exit 2): ${oneLineMessage(error)}`,
    );
    return 2;
  }
  if (parsed.values.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    if (parsed.values.preflight) {
      const { exitCode, output } = runPreflight({
        cwd: process.cwd(),
        baseRef: parsed.values.base,
        stripTypes: parsed.values["strip-types"],
        pairs,
      });
      process.stdout.write(output);
      return exitCode;
    }
    const { exitCode, output } = runTestInventory({
      cwd: process.cwd(),
      baseRef: parsed.values.base,
      patterns: parsed.positionals,
      pureMove: parsed.values["pure-move"],
      stripTypes: parsed.values["strip-types"],
      summary: parsed.values.summary,
      noAdvisory: parsed.values["no-advisory"],
      pairs,
    });
    process.stdout.write(output);
    return exitCode;
  } catch (error) {
    const message = errorMessageText(error);
    console.error(
      `test-inventory: ${message}\nRESULT: ERROR (exit 2): ${oneLineMessage(error)}`,
    );
    return 2;
  }
}

process.exitCode = main(process.argv.slice(2));
