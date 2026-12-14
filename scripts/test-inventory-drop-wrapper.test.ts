// `--drop-wrapper`: a class wrapper may leave in the change that moves its last
// caller, and only then.
import assert from "node:assert/strict";
import test from "node:test";
import {
  FILES,
  RENAME,
  classBase,
  classHead,
  dropped,
  methods,
} from "./test-inventory-drop-fixture.ts";
import { fixture, pair, passes, prove } from "./test-inventory-move-fixture.ts";

test("a wrapper whose last caller moved is dropped, the call listed and counted", (t) => {
  const { exitCode, output } = dropped(t);
  // The rename and the dropped call are one advisory each.
  passes(output, exitCode, 2);
  assert.match(output, /\[dropped wrapper call\] this\.describe\(\.\.\.\)/);
  assert.match(output, /\(1 call\)/);
  assert.match(output, /\[dropped wrapper\] Runner\.describe/);
  assert.match(output, /\[tolerated wrapper\] Runner\.capture/);
});

test("it also passes under --strip-types and --summary", (t) => {
  const { exitCode, output } = dropped(
    t,
    {},
    { stripTypes: true, summary: true },
  );
  passes(output, exitCode, 2);
});

test("a wrapper that is called outside the moved selections fails", (t) => {
  const callers = [
    "return this.describe(turn);",
    "return this?.describe(turn);",
    'return this["describe"](turn);',
    "const f = this.describe;\n    return f(turn);",
  ];
  for (const read of callers) {
    const { exitCode, output } = dropped(t, {}, {}, { base: classBase(read) });
    assert.equal(exitCode, 1, `${read}\n${output}`);
    assert.match(
      output,
      /\[wrapper still called\] Runner\.describe is read at cli\.mjs:\d+/,
    );
  }
});

test("a reference in the moved code that is not a plain call fails", (t) => {
  const f = fixture(t, FILES);
  f.write({
    "cli.mjs": classBase().replace(
      "return await this.describe(built, extra, rest);",
      "return await this.describe?.(built, extra, rest);",
    ),
  });
  f.run("git", ["commit", "-am", "optional call"]);
  f.write({
    "cli.mjs": classHead(),
    "methods.mjs": methods("describe?.(runner, built, extra, rest)"),
  });
  const { exitCode, output } = prove(f, [
    pair("cli.mjs", "methods.mjs", {
      symbols: ["Runner.capture"],
      renames: RENAME,
      dropWrappers: ["Runner.describe"],
    }),
  ]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[wrapper still called\]/);
});

test("a wrapper that code outside the parent file calls fails", (t) => {
  for (const file of [
    'export const go = (runner) => runner.describe("a");\n',
    'export const go = (runner) => runner["describe"]("a");\n',
    'export const go = (runner) => runner\n  ?.describe("a");\n',
  ]) {
    const { exitCode, output } = dropped(t, { "engine.mjs": file });
    assert.equal(exitCode, 1, `${file}\n${output}`);
    assert.match(
      output,
      /Runner\.describe is read at engine\.mjs:\d+, outside the parent file/,
    );
  }
  // The function of the same name, called directly, is not the wrapper.
  const direct = dropped(t, {
    "engine.mjs": "export const a = () => describe(1);\n",
  });
  passes(direct.output, direct.exitCode, 2);
});

test("a dropped call whose arguments changed fails", (t) => {
  for (const call of [
    "describe(runner, built, rest)",
    "describe(runner, built, extra)",
    "describe(runner, extra, built, rest)",
    "describe(built, extra, rest)",
    "describe(runner.name, built, extra, rest)",
  ]) {
    const { exitCode, output } = dropped(t, { "methods.mjs": methods(call) });
    assert.equal(exitCode, 1, `${call}\n${output}`);
  }
  // Also when the call still reads the method, as it did.
  const kept = dropped(t, {
    "methods.mjs": methods("runner.describe(built, extra, rest)"),
  });
  assert.equal(kept.exitCode, 1, kept.output);
});

test("a member kept at head under the dropped name fails", (t) => {
  const members = [
    '\n  describe(prefix, suffix = "!") {\n    return describe(this, prefix, suffix);\n  }\n',
    "\n  describe = 1;\n",
    "\n  static describe() {\n    return 1;\n  }\n",
    "\n  get describe() {\n    return 1;\n  }\n",
  ];
  for (const member of members) {
    const { exitCode, output } = dropped(t, { "cli.mjs": classHead(member) });
    assert.equal(exitCode, 1, `${member}\n${output}`);
    assert.match(
      output,
      /\[dropped wrapper kept\] Runner\.describe is still a member/,
    );
  }
});

test("a method that is not a one-statement wrapper at the base ref fails", (t) => {
  const bodies = [
    "return describe(this, suffix, prefix);",
    "return describe(this, prefix);",
    "return describe(this, prefix, suffix) + 1;",
    'log("x");\n    return describe(this, prefix, suffix);',
    "return this.name + prefix;",
  ];
  for (const body of bodies) {
    const base = classBase().replace(
      "return describe(this, prefix, suffix);",
      body,
    );
    const { exitCode, output } = dropped(t, {}, {}, { base });
    assert.equal(exitCode, 1, `${body}\n${output}`);
    assert.match(output, /\[wrapper is not droppable\] Runner\.describe/);
  }
});

test("a change to the class other than the drop still fails, under --strip-types too", (t) => {
  const head = classHead().replace("return turn;", "return `${turn}`;");
  for (const extra of [{}, { stripTypes: true }]) {
    const { exitCode, output } = dropped(t, { "cli.mjs": head }, extra);
    assert.equal(exitCode, 1, output);
  }
  const added = dropped(t, {
    "cli.mjs": classHead("\n  other() {\n    return 1;\n  }\n"),
  });
  assert.equal(added.exitCode, 1, added.output);
});

test("the direct call must reach the function the wrapper called", (t) => {
  const other = dropped(t, {
    "methods.mjs": methods(
      undefined,
      'import { log } from "./log.mjs";\nimport { describe } from "./other.mjs";\n',
    ),
    "other.mjs": "export const describe = () => 2;\n",
  });
  assert.equal(other.exitCode, 1, other.output);
  assert.match(other.output, /\[dropped wrapper function not imported\]/);
  const missing = dropped(t, {
    "methods.mjs": methods(undefined, 'import { log } from "./log.mjs";\n'),
  });
  assert.equal(missing.exitCode, 1, missing.output);
  assert.match(missing.output, /\[dropped wrapper function not imported\]/);
});

test("a drop that names no wrapper, or no selection, is an error", (t) => {
  assert.throws(
    () => dropped(t, {}, {}, { drops: ["Runner.nope"] }),
    /method Runner\.nope is not a member of class Runner/,
  );
  assert.throws(
    () => dropped(t, {}, {}, { drops: ["Runner.capture"] }),
    /also selected by --symbol/,
  );
  assert.throws(
    () => dropped(t, {}, {}, { drops: ["describe"] }),
    /takes <Class>\.<method>/,
  );
  const f = fixture(t, FILES);
  f.write({ "cli.mjs": classHead(), "methods.mjs": methods() });
  assert.throws(
    () =>
      prove(f, [
        pair("cli.mjs", "methods.mjs", { dropWrappers: ["Runner.describe"] }),
      ]),
    /needs a --symbol, --test or --block/,
  );
});
