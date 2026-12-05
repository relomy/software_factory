// --into-existing: an import added to the destination is part of the move only
// when it binds a name the moved code reads. Anything else, and every
// side-effect import, changes the destination's own code.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { fixture, pair, passes, prove } from "./test-inventory-move-fixture.ts";

const CHECK = "export function check(value) {\n  return helper(value);\n}\n";
const RUN = "export function run(value) {\n  return check(value);\n}\n";
const OTHER = "export const other = 1;\n";

function moveCheck(t: TestContext, added: string, existing = "") {
  const f = fixture(t, {
    "helper.ts": "export function helper(value) {\n  return value;\n}\n",
    "side-effect.ts": "globalThis.touched = true;\n",
    "source.ts": `import { helper } from "./helper.ts";\n\n${CHECK}\n${OTHER}`,
    "destination.ts": `import { check } from "./source.ts";\n${existing}\n${RUN}`,
  });
  f.write({
    "source.ts": OTHER,
    "destination.ts": `import { helper } from "./helper.ts";\n${added}\n${CHECK}\n${RUN}`,
  });
  return prove(
    f,
    [
      pair("source.ts", "destination.ts", {
        symbols: ["check"],
        intoExisting: true,
      }),
    ],
    [],
    { noAdvisory: true }
  );
}

test("an added import that binds a name the moved code reads passes", (t) => {
  const { exitCode, output } = moveCheck(t, "");
  passes(output, exitCode);
  assert.match(output, /\[added import\] \.\/helper\.ts/);
});

for (const [kind, added, specifier] of [
  [
    "an unused named import",
    'import { readFile } from "node:fs/promises";\n',
    "node:fs/promises",
  ],
  ["a side-effect import", 'import "./side-effect.ts";\n', "./side-effect.ts"],
] as const) {
  test(`${kind} added to the destination fails`, (t) => {
    const { exitCode, output } = moveCheck(t, added);
    assert.equal(exitCode, 1, output);
    const [, destination = ""] = output.split(
      "existing code of destination.ts"
    );
    assert.ok(
      destination.includes(`[import the move does not read] ${specifier}`),
      output
    );
    assert.ok(!output.includes(`[added import] ${specifier}`), output);
  });
}

test("a binding the moved code does not read, added to an import the destination had, fails", (t) => {
  const { exitCode, output } = moveCheck(
    t,
    'import { readFile, writeFile } from "node:fs/promises";\n',
    'import { readFile } from "node:fs/promises";\n'
  );
  assert.equal(exitCode, 1, output);
  assert.match(
    output,
    /\[import the move does not read\] writeFile from node:fs\/promises/
  );
});
