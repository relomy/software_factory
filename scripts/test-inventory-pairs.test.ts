// Explicit pairs: seams selected by symbol, a base file split across several
// head files by test title, and the command line that takes them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { testFile } from "./test-inventory-fixture.ts";
import { runTestInventory } from "./test-inventory-run.ts";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

test("a seam pair compares the selected symbols with the whole head file", (t) => {
  const f = fixture(t, {
    "cli.mjs":
      "function other() {\n  return 0;\n}\n\nconst limit = 3;\n\nfunction parse(args) {\n  return args.length + limit;\n}\n\nfunction validate(options) {\n  return options;\n}\n",
  });
  f.write({
    "cli.mjs": "function other() {\n  return 0;\n}\n\nconst limit = 3;\n",
    "options.ts":
      'import { x } from "./x.ts";\n\nexport function parse(args) {\n  return args.length + limit;\n}\n\nexport function validate(options) {\n  return options;\n}\n',
  });
  const files = prove(f, [
    pair("cli.mjs", "options.ts", { symbols: ["parse", "validate"] }),
  ]);
  passes(files.output, files.exitCode);
  assert.match(files.output, /symbols parse, validate/);

  f.write({ "options.ts": "export function parse(args) {\n  return 1;\n}\n" });
  const wrong = prove(f, [
    pair("cli.mjs", "options.ts", { symbols: ["parse"] }),
  ]);
  assert.equal(wrong.exitCode, 1, wrong.output);

  assert.throws(
    () => prove(f, [pair("cli.mjs", "options.ts", { symbols: ["nope"] })]),
    /symbol nope is not declared at top level in cli\.mjs/,
  );
  assert.throws(
    () => prove(f, [pair("missing.mjs", "options.ts")]),
    /missing\.mjs is not in HEAD/,
  );
});

const SPLIT_BASE = `import test from "node:test";

test("one", () => {});
test("two", () => {});
test("three", () => {});
`;

test("one base file pairs with several head files, selecting tests by title", (t) => {
  const f = fixture(t, { "all.test.mjs": SPLIT_BASE });
  f.remove("all.test.mjs");
  f.write({
    "x.test.ts": testFile("one", "three"),
    "y.test.ts": testFile("two"),
  });
  const { exitCode, output } = prove(f, [
    pair("all.test.mjs", "x.test.ts", { tests: ["one", "three"] }),
    pair("all.test.mjs", "y.test.ts", { tests: ["two"] }),
  ]);
  passes(output, exitCode);
  assert.match(output, /head working tree: 3 tests/);
});

test("a base test title in no head file, or in more than one, is reported", (t) => {
  const f = fixture(t, { "all.test.mjs": SPLIT_BASE });
  f.remove("all.test.mjs");
  f.write({
    "x.test.ts": testFile("one", "two"),
    "y.test.ts": testFile("two"),
  });
  const { exitCode, output } = prove(f, [
    pair("all.test.mjs", "x.test.ts", { tests: ["one", "two"] }),
    pair("all.test.mjs", "y.test.ts", { tests: ["two"] }),
  ]);
  assert.equal(exitCode, 1, output);
  assert.match(
    output,
    /test "three" \(all\.test\.mjs\) appears in no head file/,
  );
  assert.match(
    output,
    /test "two" \(all\.test\.mjs\) appears in more than one head file: x\.test\.ts, y\.test\.ts/,
  );
  assert.match(lastLine(output)!, /^RESULT: FAIL \(exit 1\): .*move proof/);
});

test("a source file that keeps its remaining tests counts as a head file", (t) => {
  const f = fixture(t, { "all.test.mjs": SPLIT_BASE });
  f.write({
    "all.test.mjs": testFile("two", "three"),
    "x.test.ts": testFile("one"),
  });
  const ok = prove(f, [pair("all.test.mjs", "x.test.ts", { tests: ["one"] })]);
  passes(ok.output, ok.exitCode);

  f.write({ "all.test.mjs": testFile("one", "two", "three") });
  const duplicated = prove(f, [
    pair("all.test.mjs", "x.test.ts", { tests: ["one"] }),
  ]);
  assert.equal(duplicated.exitCode, 1, duplicated.output);
  assert.match(duplicated.output, /test "one" .* more than one head file/);
});

test("--pure-move with plain paths compares the scoped files in order", (t) => {
  const f = fixture(t, {
    "a.test.ts": testFile("one"),
    "source.ts":
      "function help() {\n    const value = 1;\n    return value;\n}\n",
  });
  f.write({
    "source.ts": "",
    "helper.ts": "function help() {\n\tconst value = 1;\n\treturn value;\n}\n",
  });
  const run = (extra: Record<string, string>) => {
    f.write(extra);
    return runTestInventory({
      cwd: f.root,
      baseRef: "HEAD",
      patterns: ["a.test.ts", "source.ts", "helper.ts"],
      pureMove: true,
    });
  };
  const ok = run({});
  passes(ok.output, ok.exitCode);
  const edited = run({
    "helper.ts": "function help() {\n\tconst value = 2;\n\treturn value;\n}\n",
  });
  assert.equal(edited.exitCode, 1, edited.output);
  assert.match(edited.output, /\+ helper\.ts:2: .*const value = 2;/);
});

test("the command line takes pairs with symbols and tests, and rejects a selection before a pair", (t) => {
  const cli = join(import.meta.dirname, "test-inventory.ts");
  const f = fixture(t, {
    "a.mjs": "function f() {\n  return 1;\n}\nconst y = 2;\n",
  });
  f.write({
    "a.mjs": "const y = 2;\n",
    "b.ts": "export function f() {\n  return 1;\n}\n",
  });
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, "--base", "HEAD", ...args], {
      cwd: f.root,
      encoding: "utf8",
    });
  const ok = run("--pair", "a.mjs=b.ts", "--symbol", "f");
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(lastLine(ok.stdout), "RESULT: PASS");
  const early = run("--symbol", "f", "--pair", "a.mjs=b.ts");
  assert.equal(early.status, 2);
  assert.match(early.stderr, /--symbol must follow a --pair/);
  const malformed = run("--pair", "a.mjs");
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /--pair takes <base path>=<head path>/);
});

test("an import inserted after a shebang is not a comment edit of the next import", (t) => {
  const f = fixture(t, {
    "cli.mjs":
      '#!/usr/bin/env node\n\nimport { a } from "./a.mjs";\n\nexport function f() {\n  return a();\n}\n',
  });
  f.write({
    "cli.mjs":
      '#!/usr/bin/env node\n\nimport { g } from "./g.ts";\nimport { a } from "./a.mjs";\n\nexport function f() {\n  return a();\n}\n',
  });
  const { exitCode, output } = prove(f, [pair("cli.mjs", "cli.mjs")]);
  passes(output, exitCode);
  assert.match(output, /\[added import\] \.\/g\.ts/);
});
