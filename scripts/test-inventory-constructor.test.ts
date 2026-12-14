// A class constructor moved into a head function (`--symbol
// <Class>.constructor=<function>`): the head function takes the constructor's
// parameter pattern token for token, and the class keeps exactly
// `constructor(options) { fn(this, options); }`.
import assert from "node:assert/strict";
import test from "node:test";
import {
  CLASS_BASE,
  CONSTRUCTOR,
  FILES,
  RENAME,
  classHead,
  configure,
  moved,
} from "./test-inventory-constructor-fixture.ts";
import { fixture, pair, passes, prove } from "./test-inventory-move-fixture.ts";

const fails = (result: ReturnType<typeof moved>, text?: RegExp) => {
  assert.equal(result.exitCode, 1, result.output);
  if (text) assert.match(result.output, text);
};

test("a constructor moved with its wrapper passes and the wrapper is listed", (t) => {
  const run = moved(t, {});
  passes(run.output, run.exitCode, 1);
  assert.match(run.output, /\[tolerated wrapper\] Runner\.constructor/);
  assert.match(run.output, /\[applied rename\] this -> runner/);
});

test("the wrapper may name its parameter as it likes", (t) => {
  const run = moved(t, {
    "cli.mjs": classHead(
      "constructor(settings) {\n    configureRunner(this, settings);\n  }",
    ),
  });
  passes(run.output, run.exitCode, 1);
});

test("a typed head is compared as stripped code under --strip-types", (t) => {
  const typed = configure().replace("runner,", "runner: Runner,");
  const f = fixture(t, FILES);
  f.write({
    "cli.mjs": classHead().replace("configure.mjs", "configure.ts"),
    "configure.ts": `interface Runner {\n  name: string;\n}\n${typed}`,
  });
  const run = prove(
    f,
    [
      pair("cli.mjs", "configure.ts", {
        symbols: [CONSTRUCTOR],
        renames: RENAME,
      }),
    ],
    [],
    { stripTypes: true },
  );
  assert.equal(run.exitCode, 0, run.output);
  assert.match(run.output, /\[tolerated wrapper\] Runner\.constructor/);
});

test("a changed statement in the moved body fails", (t) => {
  fails(
    moved(t, {
      "configure.mjs": configure().replace(
        "runner.timeout = timeout;",
        "runner.timeout = timeout + 1;",
      ),
    }),
  );
});

test("a dropped assignment fails, with or without --strip-types", (t) => {
  const dropped = {
    "configure.mjs": configure().replace("  runner.isReady = isReady;\n", ""),
  };
  fails(moved(t, dropped));
  fails(
    moved(t, dropped, { stripTypes: true }),
    /constructor assignments differ/,
  );
});

test("a super call left in the constructor fails", (t) => {
  const f = fixture(t, {
    ...FILES,
    "cli.mjs": CLASS_BASE.replace(
      "class Runner {",
      "class Runner extends Base {",
    ).replace("    if (!name) {", "    super();\n    if (!name) {"),
  });
  const base = classHead().replace(
    "class Runner {",
    "class Runner extends Base {",
  );
  f.write({
    "cli.mjs": base,
    "configure.mjs": configure().replace(
      "  if (!name) {",
      "  super();\n  if (!name) {",
    ),
  });
  const run = prove(
    f,
    [
      pair("cli.mjs", "configure.mjs", {
        symbols: [CONSTRUCTOR],
        renames: RENAME,
      }),
    ],
    [],
    { stripTypes: true },
  );
  fails(run, /super in a moved constructor/);
});

test("a changed default fails", (t) => {
  fails(
    moved(t, {
      "configure.mjs": configure(
        undefined,
        "{ name, timeout = 5, isReady = () => false } = {}",
      ),
    }),
  );
  fails(
    moved(t, {
      "configure.mjs": configure(
        undefined,
        "{ name, timeout = DEFAULT_TIMEOUT, isReady = () => true } = {}",
      ),
    }),
  );
});

test("a reordered or renamed member of the parameter pattern fails", (t) => {
  fails(
    moved(t, {
      "configure.mjs": configure(
        undefined,
        "{ timeout = DEFAULT_TIMEOUT, name, isReady = () => false } = {}",
      ),
    }),
  );
  fails(
    moved(t, {
      "configure.mjs": configure(
        undefined,
        "{ name, timeout = DEFAULT_TIMEOUT, isReady: ready = () => false } = {}",
      ),
    }),
  );
});

test("a wrapper that is not exactly `fn(this, options);` fails", (t) => {
  const bodies = [
    "configureRunner(this, options);\n    this.extra = 1;",
    "return configureRunner(this, options);",
    "configureRunner(this, options, 1);",
    "configureRunner(options);",
    "configureRunner(options, this);",
    "await configureRunner(this, options);",
    "",
  ];
  for (const body of bodies) {
    fails(
      moved(t, {
        "cli.mjs": classHead(`constructor(options) {\n    ${body}\n  }`),
      }),
      undefined,
    );
  }
});

test("a wrapper whose parameter is not one plain name fails", (t) => {
  for (const params of ["{ name }", "options = {}", "options, extra", ""]) {
    fails(
      moved(t, {
        "cli.mjs": classHead(
          `constructor(${params}) {\n    configureRunner(this, options);\n  }`,
        ),
      }),
    );
  }
});

test("a `this` left in the moved body fails", (t) => {
  // In the head function.
  fails(
    moved(t, {
      "configure.mjs": configure().replace(
        "runner.name = name;",
        "this.name = name;",
      ),
    }),
  );
  // Left by the proof: no `--rename this=runner` declared.
  const f = fixture(t, FILES);
  f.write({ "cli.mjs": classHead(), "configure.mjs": configure() });
  const bare = prove(f, [
    pair("cli.mjs", "configure.mjs", { symbols: [CONSTRUCTOR] }),
  ]);
  fails(bare, /this left in a moved method/);
});

test("a missing constructor fails, at base and at head", (t) => {
  const f = fixture(t, {
    ...FILES,
    "cli.mjs": CLASS_BASE.replace(/  constructor[\s\S]*?\n  }\n\n/, ""),
  });
  f.write({ "cli.mjs": classHead(), "configure.mjs": configure() });
  assert.throws(
    () =>
      prove(f, [
        pair("cli.mjs", "configure.mjs", {
          symbols: [CONSTRUCTOR],
          renames: RENAME,
        }),
      ]),
    /Runner\.constructor is not a member of class Runner/,
  );
  // The class lost its constructor at head: the remainder differs.
  fails(moved(t, { "cli.mjs": classHead("") }));
});

test("a constructor is selected only with a head function name", (t) => {
  assert.throws(
    () => moved(t, {}, {}, ["Runner.constructor"]),
    /Runner\.constructor is not a plain method.*=<head function>/,
  );
  assert.throws(
    () => moved(t, {}, {}, ["Runner.describe=configureRunner"]),
    /only a constructor is selected with =<head function>/,
  );
});

test("a field initialiser and the other members stay untouched remainder", (t) => {
  fails(
    moved(t, {
      "cli.mjs": classHead().replace(
        "reportsReadiness = true;",
        "reportsReadiness = false;",
      ),
    }),
  );
  fails(
    moved(t, {
      "cli.mjs": classHead().replace(
        "return this.name;",
        "return this.timeout;",
      ),
    }),
  );
});
