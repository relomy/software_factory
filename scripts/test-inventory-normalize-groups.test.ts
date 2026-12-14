// Redundant grouping parentheses are normalized like a trailing comma
// (test-inventory-normalize-groups.ts): a pair that stands for a whole
// expression goes, each place the sides disagree is an advisory, and any pair
// an operator, call, member access, sequence or object body depends on stays a
// difference, in both directions.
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

const GROUPS = /\[normalized redundant parentheses\]/g;
const count = (output: string) => output.match(GROUPS)?.length ?? 0;

const NORMALIZED: [string, string, string][] = [
  [
    "an arrow body that is a conditional",
    "const f = (x) => (x ? 1 : 2);\n",
    "const f = (x) => x ? 1 : 2;\n",
  ],
  ["an assigned value", "const a = (b + c);\n", "const a = b + c;\n"],
  ["an assigned await", "a = (await f());\n", "a = await f();\n"],
  [
    "a returned value that prettier wrapped",
    "function f() {\n  return (\n    a && b\n  );\n}\n",
    "function f() {\n  return a && b;\n}\n",
  ],
  ["a thrown value", "throw (new Error(a));\n", "throw new Error(a);\n"],
  ["a sole argument", "f((a ?? b));\n", "f(a ?? b);\n"],
  ["one of several arguments", "f(a, (b || c), d);\n", "f(a, b || c, d);\n"],
  ["an array element", "const a = [(b + c)];\n", "const a = [b + c];\n"],
  ["a compound assignment", "a += (b * c);\n", "a += b * c;\n"],
  ["a nested pair", "const a = ((b));\n", "const a = b;\n"],
  [
    "a method named return",
    "const a = (gen.return(b));\n",
    "const a = gen.return(b);\n",
  ],
];

for (const [name, base, head] of NORMALIZED) {
  test(`redundant parentheses around ${name} are normalized, both ways`, (t) => {
    const added = whole(t, base, head);
    passes(added.output, added.exitCode, 1);
    assert.match(
      added.output,
      /\[normalized redundant parentheses\] a\.mjs:\d+: removed from the head/,
    );
    const removed = whole(t, head, base);
    passes(removed.output, removed.exitCode, 1);
    assert.match(removed.output, /added in the head/);
    const same = whole(t, base, base);
    passes(same.output, same.exitCode);
    assert.equal(count(same.output), 0);
  });
}

test("a pair of redundant parentheses beside a trailing comma are both normalized", (t) => {
  const { exitCode, output } = whole(
    t,
    "const a = f((b + c));\n",
    "const a = f(\n  b + c,\n);\n",
  );
  passes(output, exitCode, 2);
});

// What the parentheses of these do at runtime, so they stay a difference.
const SIGNIFICANT: [string, string, string][] = [
  ["operator precedence", "a = (b + c) * d;\n", "a = b + c * d;\n"],
  ["a left operand", "a = (b || c) ?? d;\n", "a = b || c ?? d;\n"],
  ["a right operand", "a = b * (c + d);\n", "a = b * c + d;\n"],
  ["a condition", "a = (b ? c : d) ? e : f;\n", "a = b ? c : d ? e : f;\n"],
  ["a sequence expression", "a = (b, c);\n", "a = b, c;\n"],
  ["a sequence as one argument", "f((a, b));\n", "f(a, b);\n"],
  [
    "an arrow body that is an object",
    "const f = () => ({});\n",
    "const f = () => {};\n",
  ],
  [
    "an arrow body that is a sequence",
    "const f = () => (a, b);\n",
    "const f = () => a, b;\n",
  ],
  [
    "an immediately invoked function",
    "(function () {})();\n",
    "function () {}();\n",
  ],
  ["an optional chain cut short", "a = (b?.c).d;\n", "a = b?.c.d;\n"],
  ["a call", "f(a);\n", "f a;\n"],
  ["a call's argument list", "a = f(b);\n", "a = f b;\n"],
  ["a method named return", "gen.return(a);\n", "gen.return a;\n"],
  ["a condition of `if`", "if (a) b();\n", "if a b();\n"],
  ["an arrow's parameters", "const f = (a) => b;\n", "const f = a => b;\n"],
  [
    "an `in` in a for initializer",
    "for (var i = (a in b); ;) {}\n",
    "for (var i = a in b; ;) {}\n",
  ],
  ["a member access", "a = (b).c;\n", "a = b.c;\n"],
  ["a call result", "a = (b)();\n", "a = b();\n"],
  [
    "a line break after return",
    "function f() {\n  return (a);\n}\n",
    "function f() {\n  return\n  (a);\n}\n",
  ],
  ["a template tag", "a = (b)`c`;\n", "a = b`c`;\n"],
];

for (const [name, base, head] of SIGNIFICANT) {
  test(`the parentheses of ${name} stay a difference`, (t) => {
    for (const [from, to] of [
      [base, head],
      [head, base],
    ] as const) {
      const { exitCode, output } = whole(t, from, to);
      assert.equal(exitCode, 1, `${to}\n${output}`);
      assert.match(output, /RESULT: FAIL/);
    }
  });
}

test("redundant parentheses do not excuse a changed token beside them", (t) => {
  const { exitCode, output } = whole(t, "a = (b + c);\n", "a = b - c;\n");
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[changed\]/);
});

test("a symbol comparison reads the same normalization", (t) => {
  const f = fixture(t, {
    "a.mjs": "export function run() {\n  return (call(1, 2));\n}\n",
  });
  f.write({
    "a.mjs": "",
    "b.mjs": "export function run() {\n  return call(1, 2);\n}\n",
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
      STEPS_BODY.replace("prepare(options)", "prepare((options))"),
    ),
  });
  const { exitCode, output } = prove(f, [
    pair("cli.mjs", "extract.mjs", { blocks: [STEPS_BLOCK] }),
  ]);
  passes(output, exitCode, 1);
  assert.equal(count(output), 1);
});
