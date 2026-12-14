// What fails in a block of a class method: a changed, dropped, added or
// reordered statement, a change in the method around the block, a call site
// that is not a call of the extracted function, and a `this` that is left
// behind or that the rename cannot read safely.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BASE,
  BODY_PAIR,
  CATCH_PAIR,
  FILES,
  FINALLY_PAIR,
  RECOVER,
  TURNS,
  head,
  proveMethod,
} from "./test-inventory-block-method-fixture.ts";
import { passes } from "./test-inventory-move-fixture.ts";

const STRIP = [true, false] as const;

test("a changed statement inside the block fails, with or without --strip-types", (t) => {
  for (const stripTypes of STRIP) {
    const changed = proveMethod(
      t,
      {
        "cli.mjs": head(["catch"]),
        "recover.mjs": RECOVER.replace("output ??=", "output ||="),
      },
      [CATCH_PAIR],
      { stripTypes },
    );
    assert.equal(changed.exitCode, 1, changed.output);
    assert.match(changed.output, /RESULT: FAIL \(exit 1\)/);
  }
});

test("a dropped, added or reordered statement of the block fails", (t) => {
  const cases = [
    RECOVER.replace("  output ??= result?.output;\n", ""),
    RECOVER.replace("  context.log", "  runner.touch();\n  context.log"),
    RECOVER.replace(
      "  output ??= result?.output;\n  finalEvidence ??= await runner.capture(error);\n",
      "  finalEvidence ??= await runner.capture(error);\n  output ??= result?.output;\n",
    ),
  ];
  for (const recover of cases) {
    const { exitCode, output } = proveMethod(
      t,
      { "cli.mjs": head(["catch"]), "recover.mjs": recover },
      [CATCH_PAIR],
    );
    assert.equal(exitCode, 1, output);
  }
});

test("a change in the method outside the block fails", (t) => {
  const outside = [
    [
      "signature",
      head(["catch"]).replace(
        "runPhase(options, context)",
        "runPhase(options)",
      ),
    ],
    [
      "sibling statement",
      head(["catch"]).replace(
        "const label = this.name;",
        "const label = this.id;",
      ),
    ],
    [
      "frame",
      head(["catch"]).replace(
        "} finally {",
        "} catch (other) {\n    } finally {",
      ),
    ],
    ["no call", head(["catch"]).replace(/ {6}await recover\(.*\n/, "")],
    [
      "another method",
      head(["catch"]).replace("return options;", "return null;"),
    ],
  ] as const;
  for (const [name, parent] of outside) {
    const { exitCode, output } = proveMethod(
      t,
      { "cli.mjs": parent, "recover.mjs": RECOVER },
      [CATCH_PAIR],
    );
    assert.equal(exitCode, 1, `${name}: ${output}`);
  }
});

test("a call site that names another function is a block without a call site", (t) => {
  const { exitCode, output } = proveMethod(
    t,
    {
      "cli.mjs": head(["body"]).replace(
        "await runTurns(this,",
        "await runOther(this,",
      ),
      "turns.mjs": TURNS,
    },
    [BODY_PAIR],
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[block without call site\]/);
});

test("the destructuring call site must bind a plain pattern", (t) => {
  const call = (binding: string) =>
    proveMethod(
      t,
      {
        "cli.mjs": head(["body"]).replace(
          "const { result, output, finalEvidence } =",
          binding,
        ),
        "turns.mjs": TURNS,
      },
      [BODY_PAIR],
    );
  passes(call("const { result, output, finalEvidence: kept } =").output, 0, 1);
  const member = call("const { result, output, finalEvidence: this.kept } =");
  assert.equal(member.exitCode, 1, member.output);
});

test("a block that reads this without --rename this fails, as does one that leaves this behind", (t) => {
  const left = proveMethod(
    t,
    {
      "cli.mjs": head(["finally"]),
      "release.mjs": RELEASE_THIS,
    },
    [{ ...FINALLY_PAIR, renames: [] }],
  );
  assert.equal(left.exitCode, 1, left.output);
  assert.match(left.output, /\[this left in a moved block\] Runner\.runPhase/);
  // With the rename declared, a head that still reads `this` is a changed block.
  const still = proveMethod(
    t,
    { "cli.mjs": head(["finally"]), "release.mjs": RELEASE_THIS },
    [FINALLY_PAIR],
  );
  assert.equal(still.exitCode, 1, still.output);
  assert.match(still.output, /\[removed\]/);
  // Under --strip-types the guard still gates.
  const stripped = proveMethod(
    t,
    { "cli.mjs": head(["finally"]), "release.mjs": RELEASE_THIS },
    [FINALLY_PAIR],
    { stripTypes: true },
  );
  assert.equal(stripped.exitCode, 1, stripped.output);
});

test("a rename of this inside a nested function of the block is refused", (t) => {
  const nested = BASE.replace(
    "await this.release(label);",
    "await [label].map(function (l) { return this.release(l); })[0];",
  );
  const parent = head(["finally"]).replace(
    "      await release(this, label);\n",
    "      await release(this, label);\n",
  );
  const { exitCode, output } = proveMethod(
    t,
    {
      "cli.mjs": parent,
      "release.mjs":
        "export async function release(runner, label) {\n  await [label].map(function (l) { return runner.release(l); })[0];\n}\n",
    },
    [
      {
        ...FINALLY_PAIR,
        blocks: [
          {
            symbol: "Runner.runPhase",
            within: "finally",
            first: "await [label]",
            last: "await [label]",
          },
        ],
      },
    ],
    { base: nested },
  );
  assert.equal(exitCode, 1, output);
  assert.match(
    output,
    /\[this in a nested function or class\] Runner\.runPhase/,
  );
});

test("--no-advisory fails the declared rename", (t) => {
  const { exitCode, output } = proveMethod(
    t,
    { "cli.mjs": head(["finally"]), "release.mjs": FILES["release.mjs"] },
    [FINALLY_PAIR],
    { noAdvisory: true },
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /advisory/);
});

const RELEASE_THIS =
  "export async function release(runner, label) {\n  await this.release(label);\n}\n";
