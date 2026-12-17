// A constructor wrapper and a dropped wrapper share the wrapper check
// (`wrapperBody`): one pair may carry both, and neither takes the other's form.
import assert from "node:assert/strict";
import test from "node:test";
import {
  FILES,
  RENAME,
  classBase,
  classHead,
  methods,
} from "./test-inventory-drop-fixture.ts";
import { fixture, pair, passes, prove } from "./test-inventory-move-fixture.ts";

const head = () =>
  classHead()
    .replace(
      'import { capture } from "./methods.mjs";',
      'import { capture } from "./methods.mjs";\nimport { configureRunner } from "./configure.mjs";',
    )
    .replace(
      "constructor(name) {\n    this.name = name;\n  }",
      "constructor(name) {\n    configureRunner(this, name);\n  }",
    );

const CONFIGURE =
  "export function configureRunner(runner, name) {\n  runner.name = name;\n}\n";

function both(t: test.TestContext, drops = ["Runner.describe"]) {
  const f = fixture(t, { ...FILES, "cli.mjs": classBase() });
  f.write({
    "cli.mjs": head(),
    "methods.mjs": methods(),
    "configure.mjs": CONFIGURE,
  });
  return prove(
    f,
    [
      pair("cli.mjs", "methods.mjs", {
        symbols: ["Runner.capture"],
        renames: RENAME,
        dropWrappers: drops,
      }),
      pair("cli.mjs", "configure.mjs", {
        symbols: ["Runner.constructor=configureRunner"],
        renames: RENAME,
      }),
    ],
    [],
    { stripTypes: true },
  );
}

test("a constructor wrapper and a dropped wrapper pass in one run", (t) => {
  const { exitCode, output } = both(t);
  passes(output, exitCode, 3);
  assert.match(output, /\[tolerated wrapper\] Runner\.constructor/);
  assert.match(output, /\[tolerated wrapper\] Runner\.capture/);
  assert.match(output, /\[dropped wrapper\] Runner\.describe/);
});

test("a constructor is not a droppable wrapper", (t) => {
  assert.throws(
    () => both(t, ["Runner.constructor"]),
    /Runner\.constructor is not a plain method/,
  );
});
