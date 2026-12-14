// Tokens that carry no runtime meaning are normalized in one place before the
// comparison (test-inventory-normalize.ts). A trailing comma before `)`, `]` or
// `}` is listed as an advisory where the sides disagree; whatever else differs
// stays a difference. The block, symbol and whole-file comparisons all read it.
import assert from "node:assert/strict";
import test from "node:test";
import {
  STEPS_BASE,
  STEPS_BLOCK,
  STEPS_HEAD,
  extractModule,
  STEPS_BODY,
} from "./test-inventory-block-fixture.ts";
import { fixture, pair, passes, prove } from "./test-inventory-move-fixture.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";

function whole(t: test.TestContext, base: string, head: string) {
  const f = fixture(t, { "a.mjs": base });
  f.write({ "a.mjs": "", "b.mjs": head });
  return prove(f, [pair("a.mjs", "b.mjs")]);
}

const COMMAS = /\[normalized trailing comma\]/g;
const count = (output: string) => output.match(COMMAS)?.length ?? 0;

test("a trailing comma before ), ] and } is normalized and listed, in a whole file", (t) => {
  const base = "const a = f(1, 2);\nconst b = [1, 2];\nconst c = { x: 1 };\n";
  const head =
    "const a = f(\n  1,\n  2,\n);\nconst b = [\n  1,\n  2,\n];\nconst c = {\n  x: 1,\n};\n";
  const { exitCode, output } = whole(t, base, head);
  passes(output, exitCode, 3);
  assert.equal(count(output), 3);
  assert.match(
    output,
    /\[normalized trailing comma\] b\.mjs:\d+: added in the head/,
  );
});

test("a trailing comma the base has and the head lacks is listed too, and one both have is silent", (t) => {
  const removed = whole(
    t,
    "const a = f(\n  1,\n  2,\n);\n",
    "const a = f(1, 2);\n",
  );
  passes(removed.output, removed.exitCode, 1);
  assert.match(removed.output, /removed from the head/);
  const same = whole(
    t,
    "const a = f(\n  1,\n  2,\n);\n",
    "const a = f(\n  1,\n  2,\n);\n",
  );
  passes(same.output, same.exitCode);
  assert.equal(count(same.output), 0);
});

test("a trailing comma beside a comment is still a trailing comma", (t) => {
  const { exitCode, output } = whole(
    t,
    "const a = f(1, 2 // last\n  /* done */);\n",
    "const a = f(1, 2, // last\n  /* done */);\n",
  );
  passes(output, exitCode, 1);
});

test("a symbol comparison reads the same normalization", (t) => {
  const f = fixture(t, {
    "a.mjs": "export function run() {\n  return call(1, 2);\n}\n",
  });
  f.write({
    "a.mjs": "",
    "b.mjs":
      "export function run() {\n  return call(\n    1,\n    2,\n  );\n}\n",
  });
  const spec: PairSpec = pair("a.mjs", "b.mjs", { symbols: ["run"] });
  const { exitCode, output } = prove(f, [spec]);
  passes(output, exitCode, 1);
  assert.equal(count(output), 1);
});

test("a block comparison reads the same normalization", (t) => {
  const f = fixture(t, { "cli.mjs": STEPS_BASE });
  f.write({
    "cli.mjs": STEPS_HEAD,
    "extract.mjs": extractModule(
      STEPS_BODY.replace("prepare(options)", "prepare(\n    options,\n  )"),
    ),
  });
  const { exitCode, output } = prove(f, [
    pair("cli.mjs", "extract.mjs", { blocks: [STEPS_BLOCK] }),
  ]);
  passes(output, exitCode, 1);
  assert.equal(count(output), 1);
});

test("a comma that separates anything, or an array hole, is not trailing", (t) => {
  const cases: [string, string][] = [
    ["const a = f(1, 2);\n", "const a = f(1);\n"],
    ["const a = f(1, 2);\n", "const a = f(1,, 2);\n"],
    ["const a = f(1, 2);\n", "const a = f(1 2);\n"],
    ["const a = [1];\n", "const a = [1,,];\n"],
    ["const a = [];\n", "const a = [,];\n"],
    ["const a = [1, 2];\n", "const a = [1,, 2];\n"],
    ["const a = { x: 1, y: 2 };\n", "const a = { x: 1 };\n"],
    ["const a = (1, 2);\n", "const a = (1);\n"],
    ["const a = f(1, 2);\n", "const a = f(1, 2,,);\n"],
  ];
  for (const [base, head] of cases) {
    const { exitCode, output } = whole(t, base, head);
    assert.equal(exitCode, 1, `${head}\n${output}`);
    assert.match(output, /\[(added|removed|changed)\]/, head);
  }
});

test("a call's parentheses and operator precedence are not normalized", (t) => {
  const cases: [string, string][] = [
    ["const a = f(1,);\n", "const a = f;\n"],
    ["const a = (b + c) * d;\n", "const a = b + c * d;\n"],
    ["const a = f(b, c,);\n", "const a = f(b), c;\n"],
    ["const a = (b, c);\n", "const a = b, c;\n"],
  ];
  for (const [base, head] of cases) {
    const { exitCode, output } = whole(t, base, head);
    assert.equal(exitCode, 1, `${head}\n${output}`);
  }
});

test("a trailing comma does not excuse a changed token beside it", (t) => {
  const { exitCode, output } = whole(
    t,
    "const a = f(1, 2);\n",
    "const a = f(\n  1,\n  3,\n);\n",
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[changed\]/);
});
