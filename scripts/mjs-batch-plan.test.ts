import assert from "node:assert/strict";
import test from "node:test";
import {
  countLines,
  formatPlan,
  parseImports,
  parseMaxLines,
  planBatches,
} from "./mjs-batch-plan.ts";

const lines = (count: number) => "x;\n".repeat(count);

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

test("counts lines with and without a final newline", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("a\nb\n"), 2);
  assert.equal(countLines("a\nb"), 2);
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
    ])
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
    ["module", true, 1]
  );
  assert.deepEqual(
    [leaf?.kind, leaf?.testOnly, leaf?.importers],
    ["pair", false, 2]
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
      ["c/long.mjs", lines(5)],
      ["c/long.test.mjs", 'import "./long.mjs";\n'],
      ["c/user.mjs", 'import "./report.mjs";\nimport "./long.mjs";\n'],
      ["c/a.mjs", 'import "./b.mjs";\n'],
      ["c/b.mjs", 'import "./a.mjs";\n'],
    ]),
    { maxLines: 4, outOfScope: ["c/report.mjs", "c/report.test.mjs"] }
  );
  assert.deepEqual(plan.layers, []);
  assert.deepEqual(
    plan.waiting.map((unit) => [unit.files[0]?.path, unit.waitsOn]),
    [
      ["c/a.mjs", ["c/b.mjs"]],
      ["c/b.mjs", ["c/a.mjs"]],
      ["c/user.mjs", ["c/long.mjs", "c/report.mjs"]],
    ]
  );
  assert.deepEqual(plan.excluded, [
    { path: "c/long.mjs", lines: 5, reason: "c/long.mjs: over 4 lines" },
    { path: "c/long.test.mjs", lines: 1, reason: "c/long.mjs: over 4 lines" },
    {
      path: "c/report.mjs",
      lines: 1,
      reason:
        "c/report.mjs: out of scope of #623; c/report.test.mjs: out of scope of #623",
    },
    {
      path: "c/report.test.mjs",
      lines: 1,
      reason:
        "c/report.mjs: out of scope of #623; c/report.test.mjs: out of scope of #623",
    },
  ]);
});

test("formats layers, waiting units and exclusions with line counts", () => {
  const plan = planBatches(
    new Map([
      ["a.mjs", lines(2)],
      ["a.test.mjs", 'import "./a.mjs";\n'],
      ["b.mjs", 'import "./c.mjs";\n'],
      ["c.mjs", lines(9)],
    ]),
    { maxLines: 5, outOfScope: [] }
  );
  assert.equal(
    formatPlan(plan),
    [
      "layer 0: 1 units, 3 lines",
      "  a.mjs (2) + a.test.mjs (1) [0 importers]",
      "",
      "not layered: 1 units, 1 lines",
      "  b.mjs (1) [0 importers] waits on c.mjs",
      "",
      "excluded: 1 files",
      "  c.mjs (9): c.mjs: over 5 lines",
      "",
    ].join("\n")
  );
});

test("reads --max-lines and rejects anything else", () => {
  assert.equal(parseMaxLines([]), 230);
  assert.equal(parseMaxLines(["--max-lines", "200"]), 200);
  for (const argv of [
    ["--max-lines"],
    ["--max-lines", "x"],
    ["--other", "1"],
  ]) {
    assert.throws(
      () => parseMaxLines(argv),
      /usage: node scripts\/mjs-batch-plan\.ts/
    );
  }
});
