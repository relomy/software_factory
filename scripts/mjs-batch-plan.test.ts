import assert from "node:assert/strict";
import test from "node:test";
import {
  estimateTokens,
  formatPlan,
  parseImports,
  parseMaxTokens,
  planBatches,
} from "./mjs-batch-plan.ts";

// Each line is four characters, so `count` lines estimate to `count` tokens.
const tokenText = (count: number) => "abcd\n".repeat(count);

const paths = (units: { files: { path: string }[] }[]) =>
  units.map((unit) => unit.files.map((file) => file.path));

test("reads static, re-export, side-effect and dynamic relative imports", () => {
  const source = [
    'import a from "./a.mjs";',
    'import { b } from "../b.ts";',
    'export { c } from "./c.mjs";',
    'import "./d.mjs";',
    'const e = await import("./e.mjs");',
    'import assert from "node:assert/strict";',
    'import x from "pkg";',
  ].join("\n");
  assert.deepEqual(parseImports(source), [
    "./a.mjs",
    "../b.ts",
    "./c.mjs",
    "./d.mjs",
    "./e.mjs",
  ]);
});

test("estimates tokens as the lint rule does: ceil of trimmed line lengths over 4", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd\n"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  // Indentation and trailing blanks are not counted; \r\n, \r and \n all end a line.
  assert.equal(estimateTokens("    abcd\n\tefgh  \r\n  ij\rkl\n\n"), 3);
});

test("pairs a module with its own test and layers units by their .mjs imports", () => {
  const plan = planBatches(
    new Map([
      ["lib/leaf.mjs", 'import t from "./typed.ts";\n'],
      ["lib/leaf.test.mjs", 'import leaf from "./leaf.mjs";\n'],
      ["lib/typed.ts", 'import leaf from "./leaf.mjs";\n'],
      ["lib/mid.mjs", 'import leaf from "./leaf.mjs";\n'],
      ["lib/top.test.mjs", 'import mid from "./mid.mjs";\n'],
      ["lib/fake.mjs", "export const fake = 1;\n"],
      ["lib/other.test.mjs", 'import { fake } from "./fake.mjs";\n'],
    ]),
  );
  assert.deepEqual(plan.layers.map(paths), [
    [["lib/fake.mjs"], ["lib/leaf.mjs", "lib/leaf.test.mjs"]],
    [["lib/mid.mjs"], ["lib/other.test.mjs"]],
    [["lib/top.test.mjs"]],
  ]);
  const [fake, leaf] = plan.layers[0] ?? [];
  const other = plan.layers[1]?.[1];
  assert.deepEqual(
    [fake?.kind, fake?.testOnly, fake?.importers],
    ["module", true, 1],
  );
  assert.deepEqual(
    [leaf?.kind, leaf?.testOnly, leaf?.importers],
    ["pair", false, 2],
  );
  assert.deepEqual([other?.kind, other?.testOnly], ["test", false]);
  assert.deepEqual(plan.waiting, []);
  assert.deepEqual(plan.excluded, []);
});

test("excludes out-of-scope and long files with their pair, and holds back their importers", () => {
  const plan = planBatches(
    new Map([
      ["c/report.mjs", "export {};\n"],
      ["c/report.test.mjs", 'import "./report.mjs";\n'],
      ["c/long.mjs", tokenText(12)],
      ["c/long.test.mjs", 'import "./long.mjs";\n'],
      ["c/user.mjs", 'import "./report.mjs";\nimport "./long.mjs";\n'],
      ["c/a.mjs", 'import "./b.mjs";\n'],
      ["c/b.mjs", 'import "./a.mjs";\n'],
    ]),
    { maxTokens: 11, outOfScope: ["c/report.mjs", "c/report.test.mjs"] },
  );
  assert.deepEqual(plan.layers, []);
  assert.deepEqual(
    plan.waiting.map((unit) => [unit.files[0]?.path, unit.waitsOn]),
    [
      ["c/a.mjs", ["c/b.mjs"]],
      ["c/b.mjs", ["c/a.mjs"]],
      ["c/user.mjs", ["c/long.mjs", "c/report.mjs"]],
    ],
  );
  assert.deepEqual(plan.excluded, [
    {
      path: "c/long.mjs",
      tokens: 12,
      reason: "c/long.mjs: over 11 estimated tokens",
    },
    {
      path: "c/long.test.mjs",
      tokens: 5,
      reason: "c/long.mjs: over 11 estimated tokens",
    },
    {
      path: "c/report.mjs",
      tokens: 3,
      reason:
        "c/report.mjs: out of scope of #623; c/report.test.mjs: out of scope of #623",
    },
    {
      path: "c/report.test.mjs",
      tokens: 6,
      reason:
        "c/report.mjs: out of scope of #623; c/report.test.mjs: out of scope of #623",
    },
  ]);
});

test("cuts off by estimated tokens, not lines", () => {
  const plan = planBatches(
    new Map([
      // 1 line, 9 tokens: dense, over the cut-off.
      ["dense.mjs", "x".repeat(36)],
      // 9 lines, 5 tokens: many short lines, under it.
      ["spread.mjs", "ab\n".repeat(9)],
    ]),
    { maxTokens: 8, outOfScope: [] },
  );
  assert.deepEqual(plan.layers.map(paths), [[["spread.mjs"]]]);
  assert.deepEqual(plan.excluded, [
    {
      path: "dense.mjs",
      tokens: 9,
      reason: "dense.mjs: over 8 estimated tokens",
    },
  ]);
});

test("formats layers, waiting units and exclusions with token estimates", () => {
  const plan = planBatches(
    new Map([
      ["a.mjs", tokenText(2)],
      ["a.test.mjs", 'import "./a.mjs";\n'],
      ["b.mjs", 'import "./c.mjs";\n'],
      ["c.mjs", tokenText(9)],
    ]),
    { maxTokens: 5, outOfScope: [] },
  );
  assert.equal(
    formatPlan(plan),
    [
      "layer 0: 1 units, 7 tokens",
      "  a.mjs (2) + a.test.mjs (5) [0 importers]",
      "",
      "not layered: 1 units, 5 tokens",
      "  b.mjs (5) [0 importers] waits on c.mjs",
      "",
      "excluded: 1 files",
      "  c.mjs (9): c.mjs: over 5 estimated tokens",
      "",
    ].join("\n"),
  );
});

test("reads --max-tokens and rejects anything else", () => {
  assert.equal(parseMaxTokens([]), 3800);
  assert.equal(parseMaxTokens(["--max-tokens", "2000"]), 2000);
  for (const argv of [
    ["--max-tokens"],
    ["--max-tokens", "x"],
    ["--max-tokens", "2000", "extra"],
    ["--max-lines", "230"],
    ["--other", "1"],
  ]) {
    assert.throws(
      () => parseMaxTokens(argv),
      /usage: node scripts\/mjs-batch-plan\.ts \[--max-tokens <n>\]/,
    );
  }
});
