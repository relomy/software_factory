import assert from "node:assert/strict";
import { test } from "node:test";
import { childEnv } from "./test-support/child-env.ts";

const MARKER = "FACTORY_UNIT_RUN_ROOT";

function withMarker(t: test.TestContext, value: string | undefined) {
  const before = process.env[MARKER];
  t.after(() => {
    if (before === undefined) delete process.env[MARKER];
    else process.env[MARKER] = before;
  });
  if (value === undefined) delete process.env[MARKER];
  else process.env[MARKER] = value;
}

test("childEnv keeps the unit run marker when the given environment lacks it", (t) => {
  withMarker(t, "/run/root");
  assert.equal(childEnv({ PATH: "/bin" })[MARKER], "/run/root");
});

test("childEnv keeps a marker the given environment already carries", (t) => {
  withMarker(t, "/run/root");
  assert.equal(childEnv({ [MARKER]: "/other" })[MARKER], "/other");
});

test("childEnv adds no marker outside a unit run", (t) => {
  withMarker(t, undefined);
  assert.equal(MARKER in childEnv({ PATH: "/bin" }), false);
});
