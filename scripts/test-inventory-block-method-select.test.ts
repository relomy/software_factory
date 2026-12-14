// Selecting a block of a class method: the paths, the errors for a method or a
// clause that is not there, the conflicts with --symbol and overlapping blocks,
// and the command line.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  BASE,
  CATCH_PAIR,
  FILES,
  FINALLY_PAIR,
  RECOVER,
  head,
  proveMethod,
} from "./test-inventory-block-method-fixture.ts";
import { fixture, lastLine } from "./test-inventory-move-fixture.ts";

test("a method not found, a class not found and an unselectable member are errors", (t) => {
  const select = (symbol: string, within?: "catch") =>
    proveMethod(t, { "cli.mjs": head(["catch"]), "recover.mjs": RECOVER }, [
      {
        ...CATCH_PAIR,
        blocks: [
          {
            symbol,
            ...(within ? { within } : {}),
            first: "output ??=",
            last: "context.log(",
          },
        ],
      },
    ]);
  assert.throws(
    () => select("Runner.missing", "catch"),
    /method Runner\.missing is not a member of class Runner in cli\.mjs/,
  );
  assert.throws(
    () => select("Other.runPhase", "catch"),
    /class Other is not declared at top level in cli\.mjs/,
  );
  assert.throws(
    () => select("Runner.constructor", "catch"),
    /Runner\.constructor is not a plain method in cli\.mjs/,
  );
});

test("a method without the clause named, or without a try, is an error naming the path", (t) => {
  const noCatch = BASE.replace(
    /    \} catch \(error\) \{\n[\s\S]*?(?=    \} finally)/,
    "",
  );
  assert.throws(
    () =>
      proveMethod(
        t,
        { "cli.mjs": noCatch, "recover.mjs": RECOVER },
        [CATCH_PAIR],
        {
          base: noCatch,
        },
      ),
    /block path `Runner\.runPhase > catch`: the body of Runner\.runPhase in cli\.mjs has no catch clause/,
  );
  const noTry = BASE.replace(
    "  invoke(options)",
    "  plain(options) {\n    const a = 1;\n    return a;\n  }\n\n  invoke(options)",
  );
  const plain = {
    ...CATCH_PAIR,
    blocks: [
      {
        symbol: "Runner.plain",
        within: "try" as const,
        first: "const a",
        last: "const a",
      },
    ],
  };
  assert.throws(
    () => proveMethod(t, { "cli.mjs": noTry }, [plain], { base: noTry }),
    /block path `Runner\.plain > try`: the body of Runner\.plain in cli\.mjs has no try statement/,
  );
});

test("`> catch` is a path of a method only; a top-level function keeps its paths", () => {
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./test-inventory.ts", import.meta.url)), ...args],
      { encoding: "utf8" },
    );
  const method = run("--pair", "a=b", "--block", "Runner.run > nope: x");
  assert.match(
    method.stderr,
    /the paths are `Runner\.run > try`, `Runner\.run > catch`, `Runner\.run > finally`, `Runner\.run > try > try`, `Runner\.run > try > catch` and `Runner\.run > try > finally`/,
  );
  const plain = run("--pair", "a=b", "--block", "run > catch: x");
  assert.match(
    plain.stderr,
    /the paths are `run > try`, `run > finally`, `run > try > try`, `run > try > catch` and `run > try > finally`/,
  );
  const deep = run("--pair", "a=b", "--block", "A.b.c: x");
  assert.match(deep.stderr, /--block takes <function>: <first statement>/);
});

test("the whole method or class selected by --symbol conflicts with a block of it", (t) => {
  const conflict = (symbol: string) =>
    proveMethod(t, { "cli.mjs": head(["catch"]), "recover.mjs": RECOVER }, [
      { ...CATCH_PAIR, symbols: [symbol] },
    ]);
  assert.throws(
    () => conflict("Runner.runPhase"),
    /--block cannot share a --pair with --symbol or --test|the whole method is also selected by --symbol/,
  );
  assert.throws(() => {
    const f = proveMethod(
      t,
      { "cli.mjs": head(["catch"]), "recover.mjs": RECOVER, "whole.mjs": "" },
      [
        CATCH_PAIR,
        {
          ...CATCH_PAIR,
          head: "whole.mjs",
          blocks: [],
          renames: [],
          symbols: ["Runner"],
        },
      ],
    );
    return f;
  }, /the whole class is also selected by --symbol/);
});

test("two blocks of one method may not overlap", (t) => {
  assert.throws(
    () =>
      proveMethod(t, { "cli.mjs": head(["catch"]), ...FILES }, [
        CATCH_PAIR,
        {
          ...FINALLY_PAIR,
          head: "recover.mjs",
          blocks: [
            {
              symbol: "Runner.runPhase",
              within: "catch",
              first: "finalEvidence ??=",
              last: "context.log(",
            },
          ],
        },
      ]),
    /overlapping --block selections in Runner\.runPhase in cli\.mjs/,
  );
});

test("the command line takes Class.method, > catch, --rename this=runner and --strip-types", (t) => {
  const f = fixture(t, { "cli.mjs": BASE });
  f.write({ "cli.mjs": head(["catch"]), "recover.mjs": RECOVER });
  const run = (...extra: string[]) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./test-inventory.ts", import.meta.url)),
        ...["--base", "HEAD", "--strip-types"],
        ...["--pair", "cli.mjs=recover.mjs"],
        ...["--block", "Runner.runPhase > catch: output ??= .. context.log("],
        ...extra,
      ],
      { cwd: f.root, encoding: "utf8" },
    );
  const ok = run("--rename", "this=runner");
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(lastLine(ok.stdout), "RESULT: PASS (1 advisory)");
  const bare = run();
  assert.equal(bare.status, 1, bare.stdout + bare.stderr);
  const missing = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("./test-inventory.ts", import.meta.url)),
      ...["--base", "HEAD", "--pair", "cli.mjs=recover.mjs"],
      ...["--block", "Runner.nowhere > catch: output ??="],
    ],
    { cwd: f.root, encoding: "utf8" },
  );
  assert.equal(missing.status, 2);
  assert.match(
    missing.stderr,
    /method Runner\.nowhere is not a member of class Runner in cli\.mjs/,
  );
});
