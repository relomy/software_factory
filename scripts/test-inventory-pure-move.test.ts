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

const unmatchedLines = (output: string) =>
  output.split("\n").filter((line) => line.startsWith("  + "));

test("pure move ignores leading whitespace when a function is dedented", (t) => {
  const f = fixture(t, {
    "a.test.ts": testFile("one"),
    "source.ts": `class Helper {\n  static {\n    function help() {\n      const value = 1;\n      return value;\n    }\n  }\n}\n`,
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
  assert.deepEqual(unmatchedLines(result.output), [
    '  + const value = "x   y";',
  ]);
});

test("pure move can miss changed template literal content after dedenting", (t) => {
  const f = fixture(t, {
    "a.test.ts": testFile("one"),
    "source.ts": "const text = `first\n    second\n`;\n",
  });
  f.write({
    "source.ts": "",
    "helper.ts": "const text = `first\nsecond\n`;\n",
  });
  const result = compare(f, ["a.test.ts", "source.ts", "helper.ts"]);
  assert.equal(result.exitCode, 0, result.output);
});

test("pure move reports only the declaration when a class method moves", (t) => {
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
  assert.deepEqual(unmatchedLines(declaration.output), [
    "  + function help() {",
  ]);

  f.write({
    "helper.ts": `function help() {\n  const value = 2;\n  return value;\n}\n`,
  });
  const edited = compare(f, files);
  assert.equal(edited.exitCode, 1, edited.output);
  assert.deepEqual(unmatchedLines(edited.output), [
    "  + function help() {",
    "  +   const value = 2;",
  ]);
});
