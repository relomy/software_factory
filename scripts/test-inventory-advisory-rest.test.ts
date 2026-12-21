// --advisory-rest: the move of the selected symbols is proved as before, and
// every difference in the rest of the base file is listed as an advisory.
import assert from "node:assert/strict";
import test from "node:test";
import {
  CLASS_BASE,
  FILES,
  METHODS,
  RENAME,
} from "./test-inventory-method-fixture.ts";
import {
  fixture,
  lastLine,
  pair,
  prove,
} from "./test-inventory-move-fixture.ts";

const MOVED = `export function moved() {
  return 1;
}
`;
const ENGINE = `import { x } from "./x.ts";

${MOVED}
export function run() {
  return build({
    a,
    b,
  });
}
`;
const ENGINE_AFTER = `import { x } from "./x.ts";
import { moved } from "./moved.ts";

export function run() {
  return build({
    a,
    b,
    c,
  });
}
`;

function setup(t: test.TestContext) {
  const f = fixture(t, { "engine.ts": ENGINE });
  f.write({ "engine.ts": ENGINE_AFTER, "moved.ts": MOVED });
  return f;
}

test("without --advisory-rest an unrelated change in the base file fails", (t) => {
  const f = setup(t);
  const { exitCode, output } = prove(f, [
    pair("engine.ts", "moved.ts", { symbols: ["moved"] }),
  ]);
  assert.equal(exitCode, 1, output);
});

test("--advisory-rest lists the unrelated change as an advisory and passes", (t) => {
  const f = setup(t);
  const { exitCode, output } = prove(f, [
    pair("engine.ts", "moved.ts", { symbols: ["moved"], advisoryRest: true }),
  ]);
  assert.equal(exitCode, 0, output);
  assert.match(lastLine(output) ?? "", /^RESULT: PASS \(\d+ advisory\)$/);
  assert.match(output, /remainder of engine\.ts/);
});

test("--advisory-rest still fails when the moved symbol itself changes", (t) => {
  const f = setup(t);
  f.write({ "moved.ts": MOVED.replace("return 1", "return 2") });
  const { exitCode, output } = prove(f, [
    pair("engine.ts", "moved.ts", { symbols: ["moved"], advisoryRest: true }),
  ]);
  assert.equal(exitCode, 1, output);
});

test("--no-advisory turns the advisory rest back into a failure", (t) => {
  const f = setup(t);
  const { exitCode } = prove(
    f,
    [pair("engine.ts", "moved.ts", { symbols: ["moved"], advisoryRest: true })],
    [],
    { noAdvisory: true },
  );
  assert.equal(exitCode, 1);
});

test("--advisory-rest fails when the moved symbol is still declared in the base file", (t) => {
  const f = fixture(t, { "engine.ts": `${MOVED}\nexport const z = 1;\n` });
  f.write({
    "engine.ts": `${MOVED}\nexport const z = 1;\n`,
    "moved.ts": MOVED,
  });
  const { exitCode, output } = prove(f, [
    pair("engine.ts", "moved.ts", { symbols: ["moved"], advisoryRest: true }),
  ]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /moved.*still declared in engine\.ts/);
});

test("--advisory-rest fails when a changed copy of the moved symbol stays in the base file", (t) => {
  const f = fixture(t, { "engine.ts": `${MOVED}\nexport const z = 1;\n` });
  f.write({
    "engine.ts": `${MOVED.replace("return 1", "return 9")}\nexport const z = 1;\n`,
    "moved.ts": MOVED,
  });
  const { exitCode } = prove(f, [
    pair("engine.ts", "moved.ts", { symbols: ["moved"], advisoryRest: true }),
  ]);
  assert.equal(exitCode, 1);
});

test("--advisory-rest on one pair of a base file but not on another is an error", (t) => {
  const f = fixture(t, {
    "engine.ts": `${MOVED}\nexport function other() {\n  return 2;\n}\n`,
  });
  f.write({
    "engine.ts": "export const z = 2;\n",
    "moved.ts": MOVED,
    "other.ts": "export function other() {\n  return 2;\n}\n",
  });
  assert.throws(
    () =>
      prove(f, [
        pair("engine.ts", "moved.ts", {
          symbols: ["moved"],
          advisoryRest: true,
        }),
        pair("engine.ts", "other.ts", { symbols: ["other"] }),
      ]),
    /--advisory-rest.*every --pair of engine\.ts/,
  );
});

test("--advisory-rest on a pair with no --symbol or --test is an error", (t) => {
  const f = setup(t);
  assert.throws(
    () => prove(f, [pair("engine.ts", "moved.ts", { advisoryRest: true })]),
    /--advisory-rest needs a --symbol or --test on engine\.ts=moved\.ts/,
  );
});

test("--advisory-rest on a pair that moves a class method is an error", (t) => {
  const f = fixture(t, { "cli.mjs": CLASS_BASE, "log.mjs": FILES["log.mjs"] });
  f.write({ "cli.mjs": CLASS_BASE, "methods.mjs": METHODS });
  assert.throws(
    () =>
      prove(f, [
        pair("cli.mjs", "methods.mjs", {
          symbols: ["Runner.describe"],
          renames: RENAME,
          advisoryRest: true,
        }),
      ]),
    /--advisory-rest cannot be used with the class method Runner\.describe/,
  );
});
