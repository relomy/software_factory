// How the move proof treats imports: added ones are tolerated, one that points
// a name somewhere else, or changes what is bound, is a difference.
import assert from "node:assert/strict";
import test from "node:test";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const BODY = "\nexport function f() {\n  return g();\n}\n";

function seamImport(
  t: test.TestContext,
  base: string,
  head: string,
  baseDir = "",
  headDir = "",
) {
  const f = fixture(t, {
    [`${baseDir}a.mjs`]: `${base}\nfunction f() {\n  return g();\n}\n`,
  });
  f.write({ [`${baseDir}a.mjs`]: "", [`${headDir}b.ts`]: `${head}${BODY}` });
  return prove(f, [
    pair(`${baseDir}a.mjs`, `${headDir}b.ts`, { symbols: ["f"] }),
  ]);
}

test("a seam import that points a name at a different module is a difference", (t) => {
  const { exitCode, output } = seamImport(
    t,
    'import { g } from "./g.mjs";\n',
    'import { g } from "./other.mjs";\n',
  );
  assert.equal(exitCode, 1, output);
  assert.match(
    output,
    /\[import specifier edit\] \.\/g\.mjs -> \.\/other\.mjs/,
  );
});

test("a seam import whose path differs but reaches the same target is tolerated and listed", (t) => {
  const { exitCode, output } = seamImport(
    t,
    'import { g } from "./g.mjs";\n',
    'import { g } from "../g.mjs";\n',
    "lib/",
    "lib/sub/",
  );
  passes(output, exitCode);
  assert.match(output, /tolerated: .*1 import path edit/);
  assert.match(output, /\[import path edit\] \.\/g\.mjs -> \.\.\/g\.mjs/);
});

test("a changed binding kind or name is a difference, not a names edit", (t) => {
  const byDefault = seamImport(
    t,
    'import g from "./g.mjs";\n',
    'import { g } from "./g.mjs";\n',
  );
  assert.equal(byDefault.exitCode, 1, byDefault.output);
  assert.match(byDefault.output, /\[import binding edit\]/);
  const aliased = seamImport(
    t,
    'import { g } from "./g.mjs";\n',
    'import { h as g } from "./g.mjs";\n',
  );
  assert.equal(aliased.exitCode, 1, aliased.output);
  assert.match(aliased.output, /\[import binding edit\]/);
});

test("a brand new import in a seam is tolerated", (t) => {
  const { exitCode, output } = seamImport(
    t,
    'import { g } from "./g.mjs";\n',
    'import { g } from "./g.mjs";\nimport { z } from "./z.mjs";\n',
  );
  passes(output, exitCode);
  assert.match(output, /1 added import/);
});

test("a .mjs to .ts specifier edit is tolerated only when that rename is a pair of the proof", (t) => {
  const f = fixture(t, {
    "a.mjs": 'import { g } from "./g.mjs";\ng();\n',
    "g.mjs": "export function g() {}\n",
  });
  f.write({
    "b.mjs": 'import { g } from "./g.ts";\ng();\n',
    "g.ts": "export function g() {}\n",
  });
  const alone = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(alone.exitCode, 1, alone.output);
  assert.match(
    alone.output,
    /\[import specifier edit\] \.\/g\.mjs -> \.\/g\.ts/,
  );
  const renamed = prove(f, [pair("a.mjs", "b.mjs"), pair("g.mjs", "g.ts")]);
  passes(renamed.output, renamed.exitCode);
  assert.match(renamed.output, /\[import path edit\] \.\/g\.mjs -> \.\/g\.ts/);
});

test("a comment attached to an added import is tolerated with it", (t) => {
  const f = fixture(t, { "a.mjs": "function f() {\n  return 1;\n}\n" });
  f.write({
    "a.mjs": "",
    "b.ts":
      '// oxlint-disable-next-line import/no-unassigned-import\nimport "./test-git-env.mjs";\n\nexport function f() {\n  return 1;\n}\n',
  });
  const { exitCode, output } = prove(f, [
    pair("a.mjs", "b.ts", { symbols: ["f"] }),
  ]);
  passes(output, exitCode);
  assert.match(output, /oxlint-disable-next-line import\/no-unassigned-import/);
});

test("a changed comment on a kept import is a difference", (t) => {
  const f = fixture(t, {
    "a.mjs": '// keep this\nimport "./x.mjs";\nrun();\n',
  });
  f.write({ "b.mjs": '// dropped\nimport "./x.mjs";\nrun();\n' });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[import comment edit\]/);
});

test("a dropped import name still used in the head is a difference", (t) => {
  const f = fixture(t, { "a.mjs": 'import { g, h } from "./g.mjs";\ng(h);\n' });
  f.write({ "b.mjs": 'import { g } from "./g.mjs";\ng(h);\n' });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[import removed \(still used\)\] .*h/);
  assert.match(lastLine(output)!, /move proof: 1 difference/);
});

test("an import the remainder no longer uses is dropped even when a property of that name remains", (t) => {
  const f = fixture(t, {
    "a.mjs":
      'import { join } from "node:path";\nfunction f() {\n  return join("a");\n}\nPromise.join(1);\n',
  });
  f.write({
    "a.mjs": "Promise.join(1);\n",
    "b.ts":
      'import { join } from "node:path";\nexport function f() {\n  return join("a");\n}\n',
  });
  const { exitCode, output } = prove(f, [
    pair("a.mjs", "b.ts", { symbols: ["f"] }),
  ]);
  passes(output, exitCode);
  assert.match(output, /\[removed import\] join from node:path/);
});

test("matched imports must keep their relative order", (t) => {
  const f = fixture(t, {
    "a.mjs":
      'import { one } from "./one.mjs";\nimport { two } from "./two.mjs";\none(two);\n',
  });
  f.write({
    "b.mjs":
      'import { two } from "./two.mjs";\nimport { one } from "./one.mjs";\none(two);\n',
  });
  const swapped = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(swapped.exitCode, 1, swapped.output);
  assert.match(swapped.output, /\[import order edit\] \.\/one\.mjs/);
  f.write({
    "b.mjs":
      'import { added } from "./added.mjs";\nimport { one } from "./one.mjs";\nimport { more } from "./more.mjs";\nimport { two } from "./two.mjs";\none(two);\n',
  });
  const added = prove(f, [pair("a.mjs", "b.mjs")]);
  passes(added.output, added.exitCode);
});

test("a new binding on a kept import is tolerated and listed", (t) => {
  const f = fixture(t, {
    "a.mjs": 'import { gitChildEnv } from "./git-env.mjs";\ngitChildEnv();\n',
  });
  f.write({
    "b.mjs":
      'import { gitChildEnv, setTimeout } from "./git-env.mjs";\ngitChildEnv();\n',
  });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  passes(output, exitCode);
  assert.match(output, /tolerated: 1 added import binding/);
  assert.match(
    output,
    /\[added import binding\] setTimeout from \.\/git-env\.mjs/,
  );
});

test("an extra declaration cannot move a module's first evaluation earlier", (t) => {
  const f = fixture(t, {
    "a.mjs": 'import "./one.mjs";\nimport { two } from "./two.mjs";\ntwo();\n',
  });
  f.write({
    "b.mjs":
      'import { extra } from "./two.mjs";\nimport "./one.mjs";\nimport { two } from "./two.mjs";\ntwo();\n',
  });
  const { exitCode, output } = prove(f, [pair("a.mjs", "b.mjs")]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[import order edit\]/);
});

test("consolidating declarations must preserve first evaluation order", (t) => {
  const f = fixture(t, {
    "a.mjs":
      'import { first } from "./one.mjs";\nimport "./two.mjs";\nimport { last } from "./one.mjs";\nfirst(last);\n',
  });
  const pairs = [pair("a.mjs", "b.mjs")];
  const combined = 'import { last, first } from "./one.mjs";\n';
  const other = 'import "./two.mjs";\n';
  f.write({ "b.mjs": other + combined + "first(last);\n" });
  const changed = prove(f, pairs);
  assert.equal(changed.exitCode, 1, changed.output);
  assert.match(changed.output, /\[import order edit\]/);
  f.write({ "b.mjs": combined + other + "first(last);\n" });
  const kept = prove(f, pairs);
  passes(kept.output, kept.exitCode);
});

test("an added import that shadows a name the base uses but does not declare is a difference", (t) => {
  const f = fixture(t, {
    "a.mjs": "const limit = 3;\nfunction f() {\n  console.log(limit);\n}\n",
  });
  f.write({
    "a.mjs": "const limit = 3;\n",
    "b.ts":
      'import { console } from "./fake-console.mjs";\nimport { limit } from "./a.mjs";\n\nexport function f() {\n  console.log(limit);\n}\n',
  });
  const { exitCode, output } = prove(f, [
    pair("a.mjs", "b.ts", { symbols: ["f"] }),
  ]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[import shadows a name the base uses\] console/);
  assert.doesNotMatch(output, /shadows a name the base uses\] limit/);
});
