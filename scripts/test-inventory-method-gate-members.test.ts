// The body gate of `--strip-types` (#607) for a `--drop-method` method and for a
// constructor; test-inventory-method-gate.test.ts holds the plain method.
import assert from "node:assert/strict";
import test from "node:test";
import {
  FILES as DROP_FILES,
  RENAME as DROP_RENAME,
  captureFn,
  classBase,
  classHead as dropHead,
  describeFn,
  methods,
} from "./test-inventory-drop-method-fixture.ts";
import {
  CONSTRUCTOR,
  FILES as CTOR_FILES,
  RENAME as CTOR_RENAME,
  classHead as ctorHead,
  configure,
} from "./test-inventory-constructor-fixture.ts";
import { fixture, pair, passes, prove } from "./test-inventory-move-fixture.ts";

const STRIP = { stripTypes: true };
const LINE = /\n\s+[-+] (cli\.mjs|methods\.ts|configure\.ts):\d+: /;

function dropped(t: test.TestContext, describe: string, capture = captureFn()) {
  const f = fixture(t, { ...DROP_FILES, "cli.mjs": classBase() });
  f.write({
    "cli.mjs": dropHead().replace("./methods.mjs", "./methods.ts"),
    "methods.ts": methods(describe, capture),
  });
  return prove(
    f,
    [
      pair("cli.mjs", "methods.ts", {
        symbols: ["Runner.capture", "Runner.describe"],
        dropMethods: ["Runner.describe"],
        renames: DROP_RENAME,
      }),
    ],
    [],
    STRIP,
  );
}

test("--drop-method: a changed, dropped or inserted statement fails under --strip-types and names its line", (t) => {
  passes(dropped(t, describeFn()).output, 0, 2);
  const changes = [
    describeFn("log(runner.name, suffix);"),
    describeFn("").replace("  \n", ""),
    describeFn("log(runner.name, prefix);\n  log(1);"),
  ];
  for (const describe of changes) {
    const { exitCode, output } = dropped(t, describe);
    assert.equal(exitCode, 1, output);
    assert.doesNotMatch(output, /\[runtime difference/);
    assert.match(output, LINE);
  }
  // The caller moved with it is a method of its own: the same gate.
  const caller = dropped(
    t,
    describeFn(),
    captureFn("describe(runner, extra, built)"),
  );
  assert.equal(caller.exitCode, 1, caller.output);
});

test("--drop-method: the erased and the tolerated stay advisory", (t) => {
  const typed = describeFn().replace(
    "export function describe(runner, prefix, suffix",
    "export function describe(runner: { name: string }, prefix: string, suffix",
  );
  const { exitCode, output } = dropped(t, typed);
  passes(output, exitCode, 2);
  assert.match(output, /\[dropped wrapper call\]/);
});

function constructed(t: test.TestContext, body?: string, pattern?: string) {
  const f = fixture(t, CTOR_FILES);
  f.write({
    "cli.mjs": ctorHead().replace("./configure.mjs", "./configure.ts"),
    "configure.ts": configure(body, pattern),
  });
  return prove(
    f,
    [
      pair("cli.mjs", "configure.ts", {
        symbols: [CONSTRUCTOR],
        renames: CTOR_RENAME,
      }),
    ],
    [],
    STRIP,
  );
}

test("a constructor: a changed, dropped or inserted statement fails under --strip-types and names its line", (t) => {
  const typed = `{
    name,
    timeout = DEFAULT_TIMEOUT,
    isReady = () => false,
  }: { name?: string } = {}`;
  const ok = constructed(t, undefined, typed);
  passes(ok.output, ok.exitCode, 1);
  const body = (change: (text: string) => string) =>
    change(`if (!name) {
    throw new Error("name is required");
  }
  runner.name = name;
  runner.timeout = timeout;
  runner.isReady = isReady;`);
  const changes = [
    body((text) => text.replace("name is required", "a name is required")),
    body((text) => text.replace("  runner.timeout = timeout;\n", "")),
    body((text) => `${text}\n  runner.ready = true;`),
    body((text) => text.replace("if (!name)", "if (name)")),
  ];
  for (const change of changes) {
    const { exitCode, output } = constructed(t, change);
    assert.equal(exitCode, 1, output);
    assert.doesNotMatch(output, /\[runtime difference/);
    assert.match(output, /RESULT: FAIL/);
  }
  assert.match(constructed(t, changes[0]).output, LINE);
});
