// --advisory-rest: the move of the selected symbols is proved as before, and
// every difference in the rest of the base file is listed as an advisory.
import assert from "node:assert/strict";
import test from "node:test";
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
