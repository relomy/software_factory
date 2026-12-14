// The wrapper the class keeps for a moved method, and what the head function
// must be: a wrapper of any other shape, or a changed signature, fails.
import assert from "node:assert/strict";
import test from "node:test";
import {
  CLASS_BASE,
  FILES,
  METHODS,
  RENAME,
  classHead,
  moved,
} from "./test-inventory-method-fixture.ts";
import { fixture, pair, passes, prove } from "./test-inventory-move-fixture.ts";

test("under --strip-types a typed head is compared as stripped code, the wrappers still gated", (t) => {
  const typed = METHODS.replace("runner,", "runner: Runner,")
    .replace(
      "(runner: Runner, prefix, suffix",
      "(runner: Runner, prefix: string, suffix",
    )
    .replace(
      "export function",
      "interface Runner {\n  name: string;\n}\nexport function",
    );
  const f = fixture(t, FILES);
  const head = classHead().replace("./methods.mjs", "./methods.ts");
  f.write({ "cli.mjs": head, "methods.ts": typed });
  const run = (parent: string, body = typed) => {
    f.write({ "cli.mjs": parent, "methods.ts": body });
    return prove(
      f,
      [
        pair("cli.mjs", "methods.ts", {
          symbols: ["Runner.describe", "Runner.capture"],
          renames: RENAME,
        }),
      ],
      [],
      { stripTypes: true },
    );
  };
  const ok = run(head);
  passes(ok.output, ok.exitCode, 1);
  // A changed body in a moved method fails, naming its line (#607).
  const changed = run(head, typed.replace("${suffix}", "${suffix}${prefix}"));
  assert.equal(changed.exitCode, 1, changed.output);
  assert.doesNotMatch(changed.output, /\[runtime difference/);
  assert.match(changed.output, /\+ methods\.ts:\d+: /);
  // The wrapper is a hard gate.
  const wrapper = run(
    head.replace(
      "describe(this, prefix, suffix)",
      "describe(this, suffix, prefix)",
    ),
  );
  assert.equal(wrapper.exitCode, 1, wrapper.output);
});

test("a wrapper may be `return fn(this, ...)` or `return await fn(this, ...)`", (t) => {
  const plain = moved(t, {
    "cli.mjs": classHead(
      undefined,
      "return capture(this, turn, { built, extra }, ...rest);",
    ),
  });
  passes(plain.output, plain.exitCode, 1);
  const awaited = moved(t, {
    "cli.mjs": classHead("return await describe(this, prefix, suffix);"),
  });
  passes(awaited.output, awaited.exitCode, 1);
  assert.match(awaited.output, /\[tolerated wrapper\] Runner\.describe/);
});

test("any other wrapper body fails", (t) => {
  const bodies = [
    "return describe(this, suffix, prefix);",
    "return describe(this, prefix);",
    "return describe(prefix, suffix);",
    "describe(this, prefix, suffix);",
    "return describe(this, prefix, suffix) + 1;",
    'return describe(this, prefix, suffix);\n    log("x");',
    "return describe(this.runner, prefix, suffix);",
  ];
  for (const body of bodies) {
    const { exitCode, output } = moved(t, { "cli.mjs": classHead(body) });
    assert.equal(exitCode, 1, `${body}\n${output}`);
    assert.match(output, /RESULT: FAIL/);
    assert.doesNotMatch(output, /\[tolerated wrapper\] Runner\.describe/);
  }
});

test("a wrapper that changes the signature fails, also under --strip-types", (t) => {
  const head = classHead().replace(
    'describe(prefix, suffix = "!") {',
    'describe(prefix, suffix = "?") {',
  );
  const plain = moved(t, { "cli.mjs": head });
  assert.equal(plain.exitCode, 1, plain.output);
  const stripped = moved(t, { "cli.mjs": head }, undefined, {
    stripTypes: true,
  });
  assert.equal(stripped.exitCode, 1, stripped.output);
});

test("a method missing from the head function file, or left whole in the class, fails", (t) => {
  const lacking = moved(t, {
    "methods.mjs": METHODS.split("\nexport async function capture")[0]!,
  });
  assert.equal(lacking.exitCode, 1, lacking.output);
  const left = moved(t, { "cli.mjs": CLASS_BASE });
  assert.equal(left.exitCode, 1, left.output);
});

test("a wrapper that calls an import from another module fails", (t) => {
  const head = classHead().replace(
    'import { capture, describe } from "./methods.mjs";',
    'import { capture } from "./methods.mjs";\nimport { describe } from "./other.mjs";',
  );
  const { exitCode, output } = moved(t, {
    "cli.mjs": head,
    "other.mjs": "export const describe = () => 1;\n",
  });
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[import specifier edit\] describe/);
});

test("a this the rename does not read fails under --strip-types too", (t) => {
  const f = fixture(t, FILES);
  f.write({ "cli.mjs": classHead(), "methods.mjs": METHODS });
  const { exitCode, output } = prove(
    f,
    [
      pair("cli.mjs", "methods.mjs", {
        symbols: ["Runner.capture"],
        renames: [{ from: "this.name", to: "runner.name" }],
      }),
    ],
    [],
    { stripTypes: true },
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[this left in a moved method\] Runner\.capture/);
});

test("a trailing comma in the wrapper's argument list or object is tolerated", (t) => {
  const broken = moved(t, {
    "cli.mjs": classHead(
      "return describe(\n      this,\n      prefix,\n      suffix,\n    );",
      "return await capture(this, turn, {\n      built,\n      extra,\n    }, ...rest);",
    ),
  });
  // The two trailing commas are now listed, one advisory each, on top of the
  // advisory the fixture already carries.
  passes(broken.output, broken.exitCode, 3);
  assert.match(broken.output, /\[tolerated wrapper\] Runner\.describe/);
  assert.match(broken.output, /\[tolerated wrapper\] Runner\.capture/);
  assert.equal(
    broken.output.match(/\[normalized trailing comma\]/g)?.length,
    2,
  );
});

test("a trailing comma does not excuse any other difference in the wrapper", (t) => {
  const bodies = [
    "return describe(this, suffix, prefix,);",
    "return describe(this, prefix, suffix, extra,);",
    "return describe(this, prefix,);",
    "return describe(this, prefix, suffix,) + 1;",
    "return describe(this, prefix, suffix,);\n    log(this);",
    "return describe(this,, prefix, suffix);",
  ];
  for (const body of bodies) {
    const { exitCode, output } = moved(t, { "cli.mjs": classHead(body) });
    assert.equal(exitCode, 1, `${body}\n${output}`);
    assert.doesNotMatch(output, /\[tolerated wrapper\] Runner\.describe/);
  }
  const object = moved(t, {
    "cli.mjs": classHead(
      undefined,
      "return await capture(this, turn, { extra, built, }, ...rest);",
    ),
  });
  assert.equal(object.exitCode, 1, object.output);
});
