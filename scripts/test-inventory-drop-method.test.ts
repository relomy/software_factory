// `--drop-method`: a method with a full body at base moves to a function and
// leaves the class in the same change, its callers in the moved code calling the
// function directly. The body is proved like any moved method.
import assert from "node:assert/strict";
import test from "node:test";
import {
  FILES,
  RENAME,
  captureFn,
  classBase,
  classHead,
  describeFn,
  methods,
  movedAndDeleted,
} from "./test-inventory-drop-method-fixture.ts";
import { fixture, pair, passes, prove } from "./test-inventory-move-fixture.ts";

test("a full-body method moved and deleted passes, the call listed and counted", (t) => {
  const { exitCode, output } = movedAndDeleted(t);
  // The rename and the direct call are one advisory each.
  passes(output, exitCode, 2);
  assert.match(output, /\[dropped wrapper call\] this\.describe\(\.\.\.\)/);
  assert.match(output, /\(1 call\)/);
  assert.match(output, /\[dropped method\] Runner\.describe/);
  assert.match(output, /\[tolerated wrapper\] Runner\.capture/);
  assert.match(output, /moved and deleted Runner\.describe/);
});

test("it also passes under --strip-types and --summary", (t) => {
  const { exitCode, output } = movedAndDeleted(
    t,
    {},
    { stripTypes: true, summary: true },
  );
  passes(output, exitCode, 2);
});

test("a changed statement in the moved body fails and is named", (t) => {
  const changes = [
    "log(runner.name, suffix);",
    "log(runner.name, prefix, 1);",
    "log(runner.name);",
  ];
  for (const change of changes) {
    const { exitCode, output } = movedAndDeleted(t, {
      "methods.mjs": methods(describeFn(change)),
    });
    assert.equal(exitCode, 1, `${change}\n${output}`);
    assert.match(output, /RESULT: FAIL/);
    // The proof names the statement and its line, on the side that differs.
    assert.match(
      output,
      /\[(removed|added|changed)\]\n\s+[-+] (cli|methods)\.mjs:\d+: .*log\(/,
    );
  }
  // A dropped or added statement fails as well.
  for (const body of [
    describeFn("").replace("  \n", ""),
    describeFn("log(runner.name, prefix);\n  log(1);"),
  ]) {
    const { exitCode, output } = movedAndDeleted(t, {
      "methods.mjs": methods(body),
    });
    assert.equal(exitCode, 1, output);
  }
});

test("a changed call of the dropped method fails, a call through the runner too", (t) => {
  for (const call of [
    "describe(runner, built)",
    "describe(runner, extra, built)",
    "describe(built, extra)",
    "runner.describe(built, extra)",
  ]) {
    const { exitCode, output } = movedAndDeleted(t, {
      "methods.mjs": methods(describeFn(), captureFn(call)),
    });
    assert.equal(exitCode, 1, `${call}\n${output}`);
  }
});

test("a member kept at head under the dropped name fails", (t) => {
  const members = [
    '\n  describe(prefix, suffix = "!") {\n    return describe(this, prefix, suffix);\n  }\n',
    "\n  describe = 1;\n",
    "\n  static describe() {\n    return 1;\n  }\n",
  ];
  for (const member of members) {
    const { exitCode, output } = movedAndDeleted(t, {
      "cli.mjs": classHead(member),
    });
    assert.equal(exitCode, 1, `${member}\n${output}`);
    assert.match(
      output,
      /\[dropped method kept\] Runner\.describe is still a member/,
    );
  }
});

test("a caller outside the moved selections fails", (t) => {
  const callers = [
    "return this.describe(turn);",
    "return this?.describe(turn);",
    'return this["describe"](turn);',
    "const f = this.describe;\n    return f(turn);",
  ];
  for (const read of callers) {
    const { exitCode, output } = movedAndDeleted(
      t,
      {},
      {},
      { base: classBase(read) },
    );
    assert.equal(exitCode, 1, `${read}\n${output}`);
    assert.match(
      output,
      /\[method still called\] Runner\.describe is read at cli\.mjs:\d+/,
    );
  }
  for (const file of [
    'export const go = (runner) => runner.describe("a");\n',
    'export const go = (runner) => runner["describe"]("a");\n',
  ]) {
    const { exitCode, output } = movedAndDeleted(t, { "engine.mjs": file });
    assert.equal(exitCode, 1, `${file}\n${output}`);
    assert.match(
      output,
      /Runner\.describe is read at engine\.mjs:\d+, outside the parent file/,
    );
  }
});

test("a change to the class other than the deletion still fails", (t) => {
  const head = classHead().replace("return turn;", "return `${turn}`;");
  for (const extra of [{}, { stripTypes: true }]) {
    const { exitCode, output } = movedAndDeleted(t, { "cli.mjs": head }, extra);
    assert.equal(exitCode, 1, output);
  }
});

test("a caller in another head file imports the function from where it moved", (t) => {
  const f = fixture(t, FILES);
  const files = (imports: string) => ({
    "cli.mjs": classHead().replace("./methods.mjs", "./capture.mjs"),
    "methods.mjs": `${describeFn()}`,
    "capture.mjs": `import { log } from "./log.mjs";\n${imports}${captureFn()}`,
  });
  const run = () =>
    prove(f, [
      pair("cli.mjs", "methods.mjs", {
        symbols: ["Runner.describe"],
        dropMethods: ["Runner.describe"],
        renames: RENAME,
      }),
      pair("cli.mjs", "capture.mjs", {
        symbols: ["Runner.capture"],
        renames: RENAME,
      }),
    ]);
  f.write(files('import { describe } from "./methods.mjs";\n'));
  const imported = run();
  passes(imported.output, imported.exitCode, 3);
  f.write(files(""));
  const missing = run();
  assert.equal(missing.exitCode, 1, missing.output);
  assert.match(
    missing.output,
    /\[dropped method function not imported\] capture\.mjs calls describe\(\.\.\.\) but does not import it from methods\.mjs/,
  );
  f.write(files('import { describe } from "./log.mjs";\n'));
  const elsewhere = run();
  assert.equal(elsewhere.exitCode, 1, elsewhere.output);
});

test("a method that is a wrapper at base is not moved and deleted", (t) => {
  const base = classBase().replace(
    /log\(this\.name, prefix\);\n\s+return [^\n]+\n/,
    "return describe(this, prefix, suffix);\n",
  );
  const { exitCode, output } = movedAndDeleted(t, {}, {}, { base });
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[method is a wrapper\] Runner\.describe/);
});

test("the method may not also be a --symbol or a --drop-wrapper, and must exist", (t) => {
  assert.throws(
    () =>
      movedAndDeleted(
        t,
        {},
        {},
        { symbols: ["Runner.capture", "Runner.describe"] },
      ),
    /--drop-method Runner\.describe: the method is also selected by --symbol/,
  );
  const f = fixture(t, FILES);
  f.write({ "cli.mjs": classHead(), "methods.mjs": methods() });
  assert.throws(
    () =>
      prove(f, [
        pair("cli.mjs", "methods.mjs", {
          symbols: ["Runner.capture", "Runner.describe"],
          dropMethods: ["Runner.describe"],
          dropWrappers: ["Runner.describe"],
          renames: RENAME,
        }),
      ]),
    /Runner\.describe: --drop-wrapper and --drop-method name the same method/,
  );
  assert.throws(
    () => movedAndDeleted(t, {}, {}, { drops: ["Runner.nope"] }),
    /method Runner\.nope is not a member of class Runner/,
  );
});
