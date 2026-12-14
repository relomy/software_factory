// The ordered, two-sided comparison: what it reports and what it tolerates.
import assert from "node:assert/strict";
import test from "node:test";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

test("a production-only pair is checked without any test path in scope", (t) => {
  const f = fixture(t, { "a.mjs": "export function f() {\n  return 1;\n}\n" });
  f.write({ "b.ts": "export function f() {\n  return 1;\n}\n" });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.ts")]);
  passes(output, exitCode);
  assert.match(output, /inventory: no test files in scope/);
});

test("a move may add export and imports, and both are listed", (t) => {
  const f = fixture(t, { "a.mjs": "function f() {\n  return g();\n}\n" });
  f.write({
    "b.ts":
      'import { h } from "./h.ts";\n\nexport function f() {\n  return g();\n}\n',
  });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.ts")]);
  passes(output, exitCode);
  assert.match(output, /tolerated: 1 added export, 1 added import/);
  assert.match(output, /import \{ h \} from "\.\/h\.ts";/);
});

test("reordered statements are reported as moved", (t) => {
  const f = fixture(t, { "a.mjs": "before();\nafter();\n" });
  f.write({ "b.mjs": "after();\nbefore();\n" });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[moved\]/);
  assert.match(output, /- a\.mjs:\d: (before|after)\(\);/);
  assert.match(output, /\+ b\.mjs:\d: (before|after)\(\);/);
  assert.match(lastLine(output)!, /^RESULT: FAIL \(exit 1\): move proof: /);
});

test("a deleted call is reported as removed", (t) => {
  const f = fixture(t, { "a.mjs": "before();\nafter();\n" });
  f.write({ "b.mjs": "after();\n" });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[removed\]/);
  assert.match(output, /- a\.mjs:1: before\(\);/);
});

test("a duplicated call is reported as added", (t) => {
  const f = fixture(t, { "a.mjs": "charge();\n" });
  f.write({ "b.mjs": "charge();\ncharge();\n" });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[added\]/);
  assert.match(output, /\+ b\.mjs:2: charge\(\);/);
});

test("a call moved between branches is reported", (t) => {
  const f = fixture(t, {
    "a.mjs": "if (ok) {\n  charge();\n} else {\n  skip();\n}\n",
  });
  f.write({ "b.mjs": "if (ok) {\n  skip();\n} else {\n  charge();\n}\n" });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[moved\]/);
});

test("interior whitespace in a string is reported, whitespace outside literals is not", (t) => {
  const f = fixture(t, { "a.mjs": 'const a = "a  b";\nconst c = f(1, 2);\n' });
  f.write({ "b.mjs": 'const a = "a b";\nconst c = f( 1,2 );\n' });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[string literal edit\]/);
  assert.match(output, /- a\.mjs:1: const a = "a {2}b";/);
  assert.match(output, /\+ b\.mjs:1: const a = "a b";/);
  assert.doesNotMatch(output, /const c/);
});

test("a changed usage string is listed as a usage string edit", (t) => {
  const f = fixture(t, {
    "a.mjs": 'const u = "usage: tool [--base <ref>]";\n',
  });
  f.write({ "b.mjs": 'const u = "usage: tool [--base <ref>] [--x]";\n' });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[usage string edit\]/);
});

test("template and regular-expression text is kept, line terminators follow JavaScript", (t) => {
  const f = fixture(t, {
    "a.mjs":
      'const t = `one\n    two`;\nconst r = /a  b\\/\\/"/g;\nconst d = x / y / z;\n',
  });
  f.write({
    "b.mjs":
      'const t = `one\r\n    two`;\r\nconst r = /a  b\\/\\/"/g;\r\nconst d = x / y / z;\r\n',
  });
  const same = prove(f, [pair("a.mjs", "b.mjs")]);
  passes(same.output, same.exitCode);

  f.write({ "b.mjs": "const t = `one\ntwo`;\nconst r = /a b/g;\n" });
  const dedent = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(dedent.exitCode, 1, dedent.output);
  assert.match(dedent.output, /const t = `one/);
  assert.match(dedent.output, /const r = \/a b\/g;/);

  const g = fixture(t, { "a.mjs": "const t = `a\u2028b`;\n" });
  g.write({ "b.mjs": "const t = `a\nb`;\n" });
  const separator = prove(g, [pair("a.mjs", "b.mjs")]);
  assert.equal(separator.exitCode, 1, separator.output);
});

test("import specifier edits are listed and fail, a replaced side-effect import fails", (t) => {
  const f = fixture(t, {
    "a.mjs": 'import { g } from "./g.mjs";\nimport "./side.mjs";\ng();\n',
  });
  f.write({
    "b.mjs": 'import { g } from "./g.ts";\nimport "./other.mjs";\ng();\n',
  });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[import specifier edit\] \.\/g\.mjs -> \.\/g\.ts/);
  assert.match(
    output,
    /\[import specifier edit\] \.\/side\.mjs -> \.\/other\.mjs/,
  );
});

test("a dropped import name or an unused import is listed but tolerated, a dropped side-effect import fails", (t) => {
  const f = fixture(t, {
    "a.mjs":
      'import { g, h } from "./g.mjs";\nimport k from "./k.mjs";\ng();\n',
  });
  f.write({ "b.mjs": 'import { g } from "./g.mjs";\ng();\n' });
  const tolerated = prove(f, [pair("a.mjs", "b.mjs")]);
  passes(tolerated.output, tolerated.exitCode);
  assert.match(tolerated.output, /2 removed imports/);

  f.write({ "a.mjs": 'import "./side.mjs";\ng();\n' });
  f.run("git", ["add", "."]);
  f.run("git", ["commit", "-m", "side"]);
  f.write({ "b.mjs": "g();\n" });
  const dropped = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(dropped.exitCode, 1, dropped.output);
  assert.match(dropped.output, /\[import removed\] .*\.\/side\.mjs/);
});

test("a dropped export is a difference, an added export is not", (t) => {
  const f = fixture(t, {
    "a.mjs": "export function f() {}\nfunction g() {}\n",
  });
  f.write({ "b.mjs": "function f() {}\nexport function g() {}\n" });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[removed\]/);
  assert.match(output, /- a\.mjs:1: export function f/);
  assert.match(output, /tolerated: 1 added export/);
});

test("reformatting that keeps every token passes, including templates, regular expressions and comments", (t) => {
  const f = fixture(t, {
    "a.mjs":
      "/**\n * Doc.\n */\nfunction f(a) {\n  const s = `x${{ y: 1 }.y}z${a / 2}`; // note\n  return /[/]/.test(s) ? a / 2 : s;\n}\n",
  });
  f.write({
    "b.ts":
      "/**\n   * Doc.\n   */\nexport function f(a) {\n    const s =\n        `x${{ y: 1 }.y}z${a / 2}`; // note\n    return /[/]/.test(s)\n        ? a / 2\n        : s;\n}\n",
  });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.ts")]);
  passes(output, exitCode);
});

test("a changed comment and a changed directive are reported", (t) => {
  const f = fixture(t, { "a.mjs": "// keep\nf(); // eslint-disable-line a\n" });
  f.write({ "b.mjs": "// kept\nf(); // eslint-disable-line b\n" });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /- a\.mjs:2: f\(\); \/\/ eslint-disable-line a/);
});

test("files that differ throughout are reported as not lined up", (t) => {
  const many = (prefix: string) =>
    Array.from({ length: 1100 }, (_, i) => `${prefix}${i}();\n`).join("");
  const f = fixture(t, { "a.mjs": many("a") });
  f.write({ "b.mjs": many("b") });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /differ by more than \d+ tokens; nothing is lined up/);
  assert.match(
    lastLine(output)!,
    /^RESULT: FAIL \(exit 1\): move proof: 1 pair not lined up$/,
  );
  assert.doesNotMatch(output, /\b0 differences/);
});

test("an in-place edit of one file is a pair of that file with itself", (t) => {
  const f = fixture(t, { "a.mjs": "one();\ntwo();\n" });
  f.write({ "a.mjs": "one();\nthree();\n" });
  const { exitCode, output } = prove(f, [pair("a.mjs", "a.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /- a\.mjs:2: two\(\);/);
  assert.match(output, /\+ a\.mjs:2: three\(\);/);
});

test("a slash that may start a regular expression keeps the rest of its line exact", (t) => {
  const f = fixture(t, {
    "a.mjs": "if (x) /a  b/.test(y);\nconst half = (a + b) / 2;\n",
  });
  f.write({ "b.mjs": "if (x) /a b/.test(y);\nconst half = (a + b) / 2;\n" });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /- a\.mjs:1: if \(x\) \/a {2}b\/\.test\(y\);/);
  assert.doesNotMatch(output, /half/);
  f.write({ "b.mjs": "if (x) /a  b/.test(y);\nconst half = (a + b) / 2;\n" });
  const same = prove(f, [pair("a.mjs", "b.mjs")]);
  passes(same.output, same.exitCode);
});

test("a line break after return, throw, break, continue or yield, or before a prefix increment, is kept", (t) => {
  const f = fixture(t, {
    "a.mjs": "function f() {\n  return value;\n}\nlet a = b\n++c;\n",
  });
  f.write({
    "b.mjs": "function f() {\n  return\n  value;\n}\nlet a = b ++c;\n",
  });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /return value;/);
  assert.match(output, /b\.mjs:5: let a = b \+\+c;/);
});

test("a line break after async changes the statement and is kept", (t) => {
  const f = fixture(t, { "a.mjs": "async function f() {}\n" });
  f.write({ "b.mjs": "async\nfunction f() {}\n" });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\+ b\.mjs:2: function f\(\) \{\}/);
});
