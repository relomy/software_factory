import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  fixtureRepo,
  testFile,
  type Fixture,
} from "./test-inventory-fixture.ts";
import { runTestInventory } from "./test-inventory-run.ts";

function fixture(t: TestContext, base: Record<string, string>): Fixture {
  const f = fixtureRepo(base);
  t.after(() => f.dispose());
  return f;
}

function compare(f: Fixture, patterns: string[]) {
  return runTestInventory({
    cwd: f.root,
    baseRef: "HEAD",
    patterns,
    pureMove: true,
  });
}

const lastLine = (output: string) => output.trimEnd().split("\n").at(-1)!;

const reported = (output: string) =>
  output.split("\n").filter((line) => /^ {4}[-+] /.test(line));

test("pure move compares import order within each source file", (t) => {
  const left =
    'import { readFile } from "node:fs";\nimport { join } from "node:path";\n';
  const right =
    'import { resolve } from "node:path";\nimport { writeFile } from "node:fs";\n';
  const f = fixture(t, {
    "a.test.ts": testFile("one"),
    "left.ts": left + "readFile(join());\n",
    "right.ts": right + "writeFile(resolve());\n",
  });
  const result = compare(f, ["a.test.ts", "left.ts", "right.ts"]);
  assert.equal(result.exitCode, 0, result.output);
});

test("pure move ignores leading whitespace when a function is dedented", (t) => {
  const f = fixture(t, {
    "a.test.ts": testFile("one"),
    "source.ts": `    function help() {\n      const value = 1;\n      return value;\n    }\n`,
  });
  f.write({
    "source.ts": "",
    "helper.ts": `function help() {\n  const value = 1;\n  return value;\n}\n`,
  });
  const result = compare(f, ["a.test.ts", "source.ts", "helper.ts"]);
  assert.equal(result.exitCode, 0, result.output);
});

test("pure move accepts tabs in place of leading spaces", (t) => {
  const f = fixture(t, {
    "a.test.ts": testFile("one"),
    "source.ts": "function help() {\n  const value = 1;\n  return value;\n}\n",
  });
  f.write({
    "source.ts": "",
    "helper.ts": "function help() {\n\tconst value = 1;\n\treturn value;\n}\n",
  });
  const result = compare(f, ["a.test.ts", "source.ts", "helper.ts"]);
  assert.equal(result.exitCode, 0, result.output);
});

test("pure move rejects changed interior whitespace", (t) => {
  const f = fixture(t, {
    "a.test.ts": testFile("one"),
    "source.ts": 'const value = "x  y";\n',
  });
  f.write({
    "source.ts": "",
    "helper.ts": 'const value = "x   y";\n',
  });
  const result = compare(f, ["a.test.ts", "source.ts", "helper.ts"]);
  assert.equal(result.exitCode, 1, result.output);
  assert.deepEqual(reported(result.output), [
    '    - source.ts:1: const value = "x  y";',
    '    + helper.ts:1: const value = "x   y";',
  ]);
});

test("pure move rejects changed template literal content after dedenting", (t) => {
  const f = fixture(t, {
    "a.test.ts": testFile("one"),
    "source.ts": "const text = `first\n    second\n`;\n",
  });
  f.write({
    "source.ts": "",
    "helper.ts": "const text = `first\nsecond\n`;\n",
  });
  const result = compare(f, ["a.test.ts", "source.ts", "helper.ts"]);
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, /\[string literal edit\]/);
  assert.deepEqual(reported(result.output), [
    "    - source.ts:1: const text = `first",
    "    + helper.ts:1: const text = `first",
  ]);
});

test("pure move reports a class method that moved out of its class", (t) => {
  const f = fixture(t, {
    "a.test.ts": testFile("one"),
    "source.ts": `class Helper {\n  help() {\n    const value = 1;\n    return value;\n  }\n}\n`,
  });
  f.write({
    "source.ts": "",
    "helper.ts": `function help() {\n  const value = 1;\n  return value;\n}\n`,
  });
  const files = ["a.test.ts", "source.ts", "helper.ts"];
  const declaration = compare(f, files);
  assert.equal(declaration.exitCode, 1, declaration.output);
  assert.match(
    lastLine(declaration.output),
    /^RESULT: FAIL \(exit 1\): move proof: 2 differences$/,
  );
  assert.deepEqual(reported(declaration.output), [
    "    - source.ts:1: class Helper {",
    "    + helper.ts:1: function help() {",
    "    - source.ts:5:   }",
  ]);

  f.write({
    "helper.ts": `function help() {\n  const value = 2;\n  return value;\n}\n`,
  });
  const edited = compare(f, files);
  assert.equal(edited.exitCode, 1, edited.output);
  assert.match(
    lastLine(edited.output),
    /^RESULT: FAIL \(exit 1\): move proof: 3 differences$/,
  );
  assert.deepEqual(reported(edited.output), [
    "    - source.ts:1: class Helper {",
    "    + helper.ts:1: function help() {",
    "    - source.ts:3:     const value = 1;",
    "    + helper.ts:2:   const value = 2;",
    "    - source.ts:5:   }",
  ]);
});

test("pure move fails when a function moves out of a class static block", (t) => {
  const f = fixture(t, {
    "a.test.ts": testFile("one"),
    "source.ts": `class Helper {\n  static {\n    function help() {\n      const value = 1;\n      return value;\n    }\n  }\n}\n`,
  });
  f.write({
    "source.ts": "",
    "helper.ts": `function help() {\n  const value = 1;\n  return value;\n}\n`,
  });
  const result = compare(f, ["a.test.ts", "source.ts", "helper.ts"]);
  assert.equal(result.exitCode, 1, result.output);
  assert.match(
    lastLine(result.output),
    /^RESULT: FAIL \(exit 1\): move proof: 2 differences$/,
  );
  assert.deepEqual(reported(result.output), [
    "    - source.ts:1: class Helper {",
    "    - source.ts:2:   static {",
    "    - source.ts:6:     }",
    "    - source.ts:7:   }",
  ]);
});

const SIDE_EFFECTS = 'import "./one.mjs";\nimport "./two.mjs";\n';
const REVERSED = 'import "./two.mjs";\nimport "./one.mjs";\n';

test("pure move rejects reordered imports in a renamed file that has only imports", (t) => {
  const f = fixture(t, {
    "a.test.ts": testFile("one"),
    "side.ts": SIDE_EFFECTS,
  });
  f.move("side.ts", "renamed.ts");
  const files = ["a.test.ts", "side.ts", "renamed.ts"];
  const kept = compare(f, files);
  assert.equal(kept.exitCode, 0, kept.output);

  f.write({ "renamed.ts": REVERSED });
  const changed = compare(f, files);
  assert.equal(changed.exitCode, 1, changed.output);
  assert.match(changed.output, /\[import order edit\]/);
});

test("pure move passes two complete modules swapped between existing paths", (t) => {
  const first = SIDE_EFFECTS + "export function one() {\n  return 1;\n}\n";
  const second = REVERSED + "export function two() {\n  return 2;\n}\n";
  const f = fixture(t, {
    "a.test.ts": testFile("one"),
    "first.ts": first,
    "second.ts": second,
  });
  f.write({ "first.ts": second, "second.ts": first });
  const files = ["a.test.ts", "first.ts", "second.ts"];
  const swapped = compare(f, files);
  assert.equal(swapped.exitCode, 0, swapped.output);

  // The same swap with one module's imports reversed is still a difference.
  f.write({ "second.ts": REVERSED + first.slice(SIDE_EFFECTS.length) });
  const changed = compare(f, files);
  assert.equal(changed.exitCode, 1, changed.output);
  assert.match(changed.output, /\[import order edit\]/);
});

test("pure move pairs a renamed module that starts with an export by its code", (t) => {
  const body = "export function one() {\n  return 1;\n}\n";
  const f = fixture(t, {
    "a.test.ts": testFile("one"),
    "other.ts": "export const other = 1;\n",
    "side.ts": SIDE_EFFECTS + body,
  });
  f.move("side.ts", "renamed.ts");
  f.write({ "renamed.ts": REVERSED + body });
  const result = compare(f, ["a.test.ts", "other.ts", "side.ts", "renamed.ts"]);
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, /\[import order edit\]/);
});
