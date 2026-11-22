// `--pure-move` without `--pair` fails closed when it cannot tell which base
// file a head file continues; an explicit `--pair` resolves each case.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  fixtureRepo,
  testFile,
  type Fixture,
} from "./test-inventory-fixture.ts";
import { runTestInventory } from "./test-inventory-run.ts";

function fixture(t: TestContext, base: Record<string, string>): Fixture {
  const f = fixtureRepo({ "a.test.ts": testFile("one"), ...base });
  t.after(() => f.dispose());
  return f;
}

function compare(f: Fixture, patterns: string[]) {
  return runTestInventory({
    cwd: f.root,
    baseRef: "HEAD",
    patterns: ["a.test.ts", ...patterns],
    pureMove: true,
  });
}

const imports = (...names: string[]) =>
  names.map((name) => `import "./${name}.mjs";\n`).join("");
const RUN = "export function run() {\n  return 1;\n}\n";

test("pure move fails an imports-only head file that shares imports with a base file but has no origin", (t) => {
  const f = fixture(t, { "lib.ts": imports("a", "b") });
  f.remove("lib.ts");
  f.write({ "index.ts": imports("b", "a", "n1", "n2", "n3", "n4") });
  const result = compare(f, ["lib.ts", "index.ts"]);
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, /\[ambiguous pairing\] index\.ts/);
  assert.match(result.output, /lib\.ts/);
  assert.match(result.output, /explicit --pair/);

  // A new file that shares at most one import target has nothing to pair.
  f.write({ "index.ts": imports("b", "n1", "n2") });
  const unrelated = compare(f, ["lib.ts", "index.ts"]);
  assert.doesNotMatch(unrelated.output, /ambiguous pairing/);
});

test("pure move fails a head file whose code starts in several base files and none has its path", (t) => {
  const f = fixture(t, {
    "a.ts": imports("b", "a") + RUN,
    "b.ts": imports("a", "b") + RUN,
  });
  f.remove("b.ts");
  f.write({ "c.ts": imports("b", "a") + RUN });
  const files = ["a.ts", "b.ts", "c.ts"];
  const result = compare(f, files);
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, /\[ambiguous pairing\] c\.ts/);
  assert.match(result.output, /a\.ts, b\.ts/);
  assert.match(result.output, /explicit --pair/);

  // The head file that keeps one of the paths is not ambiguous.
  f.remove("c.ts");
  f.write({ "b.ts": imports("a", "b") + RUN });
  const kept = compare(f, ["a.ts", "b.ts"]);
  assert.equal(kept.exitCode, 0, kept.output);
});

test("pure move fails a head file that merges the code of two base files", (t) => {
  const f = fixture(t, {
    "a.ts": imports("x", "y") + "export function one() {\n  return 1;\n}\n",
    "b.ts": imports("z", "w") + "export function two() {\n  return 2;\n}\n",
  });
  f.remove("a.ts");
  f.remove("b.ts");
  f.write({
    "c.ts":
      imports("x", "y", "w", "z") +
      "export function one() {\n  return 1;\n}\n" +
      "export function two() {\n  return 2;\n}\n",
  });
  const result = compare(f, ["a.ts", "b.ts", "c.ts"]);
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, /\[merged files\] c\.ts/);
  assert.match(result.output, /a\.ts, b\.ts/);
  assert.match(result.output, /explicit --pair/);
});
