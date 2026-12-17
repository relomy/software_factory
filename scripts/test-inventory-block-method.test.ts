// --block inside a class method (`Runner.runPhase`, `> try`, `> catch`,
// `> finally`): the method is the source function, the head function that holds
// the block is a top-level function of the leading parameter `runner`, and the
// block is compared under the rules of a top-level `--block`.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BODY_PAIR,
  CATCH_PAIR,
  FILES,
  PARTS,
  RECOVER,
  TURNS,
  head,
  proveMethod,
} from "./test-inventory-block-method-fixture.ts";
import { passes } from "./test-inventory-move-fixture.ts";

const STRIP = [true, false] as const;

for (const stripTypes of STRIP) {
  test(`the body of a method moves into a function and a destructuring call site, strip-types ${stripTypes}`, (t) => {
    const { exitCode, output } = proveMethod(
      t,
      { "cli.mjs": head(["body"]), "turns.mjs": TURNS },
      [BODY_PAIR],
      { stripTypes },
    );
    passes(output, exitCode, 1);
    assert.match(output, /block Runner\.runPhase: let result; \.\. try/);
    assert.match(output, /\[added call site\]/);
    assert.match(
      output,
      /\[applied rename\] this -> runner \(\d+ occurrences\)/,
    );
  });

  for (const [part, selected, file] of PARTS) {
    test(`a block of a method's ${part} clause moves, strip-types ${stripTypes}`, (t) => {
      const { exitCode, output } = proveMethod(
        t,
        { "cli.mjs": head([part]), [file]: FILES[file] },
        [selected],
        { stripTypes },
      );
      passes(output, exitCode, 1);
      assert.match(output, new RegExp(`block Runner\\.runPhase > ${part}: `));
      assert.match(output, /\[added call site\]/);
    });
  }
}

test("the three clauses of one method move together, each rename one advisory", (t) => {
  const { exitCode, output } = proveMethod(
    t,
    { "cli.mjs": head(["try", "catch", "finally"]), ...FILES },
    PARTS.map(([, selected]) => selected),
  );
  passes(output, exitCode, 3);
});

test("a let destructuring of a parameter lets the block reassign its names", (t) => {
  const { exitCode, output } = proveMethod(
    t,
    { "cli.mjs": head(["catch"]), "recover.mjs": RECOVER },
    [CATCH_PAIR],
  );
  passes(output, exitCode, 1);
  assert.match(output, /\[added extraction code\]/);
  // A destructuring of anything but a parameter is added code, not a wrapper.
  const other = proveMethod(
    t,
    {
      "cli.mjs": head(["catch"]),
      "recover.mjs": RECOVER.replace("= state;", "= readState();"),
    },
    [CATCH_PAIR],
  );
  assert.equal(other.exitCode, 1, other.output);
});

test("a typed head function is compared as stripped code", (t) => {
  const typed = RECOVER.replace(
    "(runner, error, state, context)",
    "(runner: Runner, error: unknown, state: State, context: Context)",
  ).replace(
    "export async",
    "interface Runner {\n  capture(e: unknown): Promise<string>;\n}\nexport async",
  );
  const { exitCode, output } = proveMethod(
    t,
    {
      "cli.mjs": head(["catch"]).replace("recover.mjs", "recover.ts"),
      "recover.ts": typed,
    },
    [{ ...CATCH_PAIR, head: "recover.ts" }],
    { stripTypes: true },
  );
  assert.equal(exitCode, 0, output);
  assert.match(output, /RESULT: PASS \(\d+ advisory\)/);
});
