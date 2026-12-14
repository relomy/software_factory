// A parent that keeps re-exporting symbols a pair moved into a folder module:
// the re-export is tolerated and listed, and nothing else added to the
// remainder is.
import assert from "node:assert/strict";
import test from "node:test";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const PARENT = `export function a() {
  return 1;
}

export function b() {
  return 2;
}

export function c() {
  return 3;
}

export function main() {
  return c();
}
`;

const MOVED = `export function a() {
  return 1;
}

export function b() {
  return 2;
}
`;

const KEPT = `export function c() {
  return 3;
}

export function main() {
  return c();
}
`;

const FROM = 'export { a, b } from "./parent/moved.ts";\n';
const IMPORT_THEN_EXPORT =
  'import { a, b } from "./parent/moved.ts";\n\nexport { a, b };\n';

function reexport(t: test.TestContext, remainder: string, moved = MOVED) {
  const f = fixture(t, { "parent.mjs": PARENT });
  f.write({ "parent.mjs": remainder, "parent/moved.ts": moved });
  return prove(f, [
    pair("parent.mjs", "parent/moved.ts", { symbols: ["a", "b"] }),
  ]);
}

test("an export-from of the moved symbols passes and is listed as a re-export", (t) => {
  const { exitCode, output } = reexport(t, `${FROM}\n${KEPT}`);
  passes(output, exitCode);
  assert.match(output, /remainder of parent\.mjs/);
  assert.match(output, /tolerated: 1 re-export/);
  assert.match(output, /export \{ a, b \} from "\.\/parent\/moved\.ts";/);
});

test("an import then an export list of the moved symbols passes and is listed", (t) => {
  const { exitCode, output } = reexport(t, `${IMPORT_THEN_EXPORT}\n${KEPT}`);
  passes(output, exitCode);
  assert.match(output, /1 re-export/);
});

test("an export-from of a symbol no pair selected fails", (t) => {
  const { exitCode, output } = reexport(
    t,
    `export { a, b, c } from "./parent/moved.ts";\n\n${KEPT.replace(/export function c\(\) \{\n {2}return 3;\n\}\n\n/, "")}`,
  );
  assert.equal(exitCode, 1, output);
  assert.doesNotMatch(output, /re-export/);
  assert.match(output, /\+ parent\.mjs:1: export \{ a, b, c \} from/);
  assert.match(lastLine(output)!, /^RESULT: FAIL \(exit 1\): move proof: /);
});

test("an export-from of a moved symbol from a module the pair did not move it to fails", (t) => {
  const { exitCode, output } = reexport(
    t,
    `${FROM.replace("moved.ts", "other.ts")}\n${KEPT}`,
  );
  assert.equal(exitCode, 1, output);
  assert.doesNotMatch(output, /re-export/);
  assert.match(output, /\[added\]/);
});

test("an aliased re-export of a moved symbol fails", (t) => {
  const { exitCode, output } = reexport(
    t,
    `export { a as z, b } from "./parent/moved.ts";\n\n${KEPT}`,
  );
  assert.equal(exitCode, 1, output);
  assert.doesNotMatch(output, /re-export/);
  assert.match(output, /\[added\]/);
});

test("an export-all of the folder module fails", (t) => {
  const { exitCode, output } = reexport(
    t,
    `export * from "./parent/moved.ts";\n\n${KEPT}`,
  );
  assert.equal(exitCode, 1, output);
  assert.doesNotMatch(output, /re-export/);
  assert.match(output, /\[added\]/);
});

test("any other added statement beside a re-export still fails", (t) => {
  const { exitCode, output } = reexport(t, `${FROM}\nsideEffect();\n\n${KEPT}`);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\+ parent\.mjs:\d+: sideEffect\(\);/);
  assert.match(output, /1 re-export/);
});

test("an export list of names imported from another module fails", (t) => {
  const { exitCode, output } = reexport(
    t,
    `${IMPORT_THEN_EXPORT.replace("moved.ts", "other.ts")}\n${KEPT}`,
  );
  assert.equal(exitCode, 1, output);
  assert.doesNotMatch(output, /re-export/);
  assert.match(output, /\+ parent\.mjs:3: export \{ a, b \};/);
});

test("an export list of names that are not imported fails", (t) => {
  const { exitCode, output } = reexport(t, `export { a, b };\n\n${KEPT}`);
  assert.equal(exitCode, 1, output);
  assert.doesNotMatch(output, /re-export/);
  assert.match(output, /\[added\]/);
});

test("a re-export does not excuse a changed moved function", (t) => {
  const { exitCode, output } = reexport(
    t,
    `${FROM}\n${KEPT}`,
    MOVED.replace("return 2;", "return 20;"),
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /return 20;/);
});

test("a re-export does not excuse a changed function that stayed", (t) => {
  const { exitCode, output } = reexport(
    t,
    `${FROM}\n${KEPT.replace("return 3;", "return 30;")}`,
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /return 30;/);
});

test("a re-export of a symbol the other pair of the base moved elsewhere fails", (t) => {
  const f = fixture(t, { "parent.mjs": PARENT });
  f.write({
    "parent.mjs": `${FROM}\n${KEPT}`,
    "parent/moved.ts": MOVED.replace(/\nexport function b[^]*$/, ""),
    "parent/second.ts": "export function b() {\n  return 2;\n}\n",
  });
  const { exitCode, output } = prove(f, [
    pair("parent.mjs", "parent/moved.ts", { symbols: ["a"] }),
    pair("parent.mjs", "parent/second.ts", { symbols: ["b"] }),
  ]);
  assert.equal(exitCode, 1, output);
  assert.doesNotMatch(output, /re-export/);
  assert.match(output, /\[added\]/);
});
