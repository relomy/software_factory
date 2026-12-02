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
// --no-advisory turns every advisory into a failure (RESULT: FAIL (exit 1): N advisory).
// --summary leaves the source lines of tolerated findings out of each pair's
// block; their counts, advisories, differences and the RESULT line are unchanged.
// The full output is the default; a PR body may use --summary output when the
// full proof is long, because tolerated findings are by definition passing.
// --pure-move without pairs treats all scoped files at base and at head as one pair, each side in path order.
// --strip-types first strips the types of each .ts base and head file, for a
// typed copy of untyped code; runtime differences then are advisory, not a gate.
// A pair of production files needs no test path; the inventory is skipped when
// no test file is in scope.
// The final output line is RESULT: PASS (RESULT: PASS (N advisory) when N > 0
// advisories were listed), RESULT: FAIL (exit 1): <reasons>, or
// RESULT: ERROR (exit 2): <message>, so tail -1 retains the outcome.
import { parseArgs } from "node:util";
import { parseBlockSpec, parseSubstitution } from "./test-inventory-block.ts";
import { isMethodSymbol } from "./test-inventory-method.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";
import { runTestInventory } from "./test-inventory-run.ts";

const USAGE = `usage: node scripts/test-inventory.ts [--base <ref>] [--pure-move] [--strip-types] [--no-advisory] [--summary] [--pair <base>=<head> [--symbol <name>]... [--test <title>]... [--block "<function>: <first> .. <last>"]... [--drop-wrapper <Class>.<method>]...]... [paths or globs...]
  --base <ref>  ref to compare against (default origin/main)
  Test inventory: reports every lost, renamed, skipped or added test between base and
                head. Pair the paths of a rename or split; a pair also scopes the run.
  --pair <base path>=<head path>
                ordered, two-sided move proof of the base file at the base ref
                against the head file in the working tree; repeatable. Ignores
                whitespace outside literals, tolerates and lists an added
                "export" and added imports, and reports every other difference
                (reordered, removed or added statements, edited strings and
                import specifiers). One base file may pair with several head files
                by --symbol or --test; the rest of the base file is compared with
                the same path at head
  --symbol <name>  with the preceding --pair: only this top-level declaration of
                the base file moved; repeatable. "<Class>.<method>" selects one
                whole method of a top-level class (a plain method, optionally
                async or a generator; not a block inside it): it moved to a head
                function of the same name that adds one leading parameter
                ('runner', or the <to> of --rename this=<to>) and is compared
                like any --symbol. The class keeps the method, with the same name
                and parameter list, as a wrapper whose body is exactly one
                statement, 'return <name>(this, <the parameters>);' or the same
                with 'return await' (listed as "tolerated wrapper"); any other
                change to the method fails, with or without --strip-types.
                'this' left in the moved method fails: declare --rename
                this=<leading parameter>. An import named like a member of a base
                class is not reported as shadowing a name the base uses.
                "<Class>.constructor=<function>" selects a constructor (the
                symbol names its head function); the class keeps
                'constructor(<name>) { <function>(this, <name>); }'
  --drop-wrapper <Class>.<method>
                with the preceding --pair (needs a --symbol, --test or --block
                on a --pair of the same base file): the class deletes the wrapper
                in this change, because the last code calling it moved. At the
                base ref the method is exactly 'return <name>(this, <the
                parameters>);' (or 'return await'); at head the class has no
                member of that name. Every 'this.<name>(args)' in the moved
                selections of the base file reads '<name>(this, args)' before the
                comparison ('--rename this=runner' then makes it
                '<name>(runner, args)'; listed as "dropped wrapper call" with its
                count, one advisory). Any other '.<name>', '?.<name>' or
                '["<name>"]' fails: in the base file outside those calls, or in
                the code of the working tree outside the parent file (an engine,
                a subclass, a test or fixture keeps the wrapper). A head file
                with a rewritten call must import <name> from the module the
                parent imports it from, or be that module. Comments directly
                before the wrapper leave with it; any other change to the class
                fails, with or without --strip-types. Repeatable
  --test <title>   with the preceding --pair: only this top-level test( of the
                base file moved; repeatable. A base test title in no head file
                or in more than one is reported
  --block "<function>[ > try | > finally | > try > try | > try > catch | > try > finally | > try[N] [> catch | > finally]]: <first> .. <last>"
                with the preceding --pair: only the statements of the body of
                this top-level function (with "> try" or "> finally", of the body
                or the finally clause of its one try statement; with "> try > try",
                "> try > catch" or "> try > finally", of that clause of the one
                try statement directly inside the body of that try; the rest of
                those try statements and every other statement must stay unchanged, and a call site that returns, or
                awaits, must do so exactly where the block's last statement
                did; a block ending in a try and catch whose every path returns
                or throws takes "return await <call>"), from the one that starts with <first>
                to the one that starts with <last> (source text, whitespace
                ignored; each must match one statement; no ".." is one
                statement), moved to the head function that holds it. Every
                difference fails, with or without --strip-types, except a
                declared --rename. The source function must hold, in the
                block's place, exactly one statement that calls the extracted
                function (listed as "added call site"); the head function may
                add only its signature, a destructuring of one of its own
                parameters before the block (defaults only literals) and a
                final return of plain names after it (listed as "added
                extraction code"; a default in its own parameter list may only be a
                literal). Repeatable; not with --symbol or --test.
                "<Class>.<method>" in place of <function> selects inside a
                plain method of a top-level class, with the same paths and the
                path "> catch" (the catch clause of the method's one try); the
                head function is a top-level function, and the method's
                "this" reads --rename this=runner (a "this" left in the moved
                code, or read in a nested function or class, fails).
                "> try[N]", "> try[N] > catch" and "> try[N] > finally" take the
                body, the catch clause and the finally clause of the Nth (from
                1) try statement of a body that has several, for a function
                and a method; without N a body with several try statements is
                an error that lists their lines. One run selects blocks of
                one try statement
  --rename <from>=<to>
                with the preceding --pair: the block reads <to> where the source
                read <from> (e.g. options.values=values); each is an identifier
                or a dotted path (a dotted <to> may replace an assignment target:
                --rename stage=progress.stage). An undotted <from> matches names, never a
                property after ".", an object key or a method name, and a
                shorthand property keeps its key ({ a } becomes { a: to });
                <to> may not already occur in the block as a name, nor be the
                <to> or <from> of another rename. Every occurrence in the block
                is replaced before the comparison; each rename applied is
                listed with its count and is one advisory; one that matches
                nothing is an error.
                Repeatable; needs a --block, or a --symbol <Class>.<method> on the
                same --pair (where --rename this=runner is the usual rename)
  --strip-types strip the types of every .ts base and head file (module.stripTypeScriptTypes,
                experimental) before the proof. A file with syntax that cannot
                be stripped (enum, parameter property) is a type strip error,
                reported apart from any diff. What then differs is advisory:
                listed, not a gate; "!" and "satisfies" are flagged as "erased
                non-null assertion" and "erased satisfies" lines, which a reviewer
                reads because they erase silently and can hide a weaker static
                contract. The parentheses of a cast of a plain name or member
                chain, "(error as Error).message", are blanked after the strip
                and listed as "erased cast parentheses". A type strip error fails the run: use
                erasable syntax. The final line reads
                "RESULT: PASS (N advisory)"
  --no-advisory fail on any advisory (a declared --rename, a runtime difference
                after --strip-types), so the run passes only as a bare RESULT: PASS.
                A pure move requires it; a typed extraction justifies each advisory
                in the PR body instead
  --summary     omit the source lines of tolerated findings (added exports and
                imports, and the like); keeps each pair's tolerated counts,
                every advisory, every difference and the RESULT line, so the
                proof still gates. The full output stays the default; when a
                proof is long, a PR body may use the --summary output, because
                tolerated findings are by definition passing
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
        renames: [],
      });
    } else if (
      ["symbol", "test", "block", "rename", "drop-wrapper"].includes(token.name)
    ) {
      const pair = pairs.at(-1);
      if (!pair) throw new Error(`--${token.name} must follow a --pair`);
      if (token.name === "block") pair.blocks.push(parseBlockSpec(value));
      else if (token.name === "rename") {
        pair.renames.push(parseSubstitution(value));
      } else if (token.name === "drop-wrapper") {
        pair.dropWrappers = [...(pair.dropWrappers ?? []), value];
      } else (token.name === "symbol" ? pair.symbols : pair.tests).push(value);
    }
  }
  for (const pair of pairs) {
    const methods = pair.symbols.some(isMethodSymbol);
    if (pair.renames.length > 0 && pair.blocks.length === 0 && !methods) {
      throw new Error(
        "--rename needs a --block on the same --pair (or a --symbol <Class>.<method>)"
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
      summary: parsed.values.summary,
      noAdvisory: parsed.values["no-advisory"],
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
