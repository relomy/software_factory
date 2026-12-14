// `--drop-wrapper` with `--block`: the last caller of a wrapper is a block of
// another method, and the wrapper leaves with the move of that block.
import assert from "node:assert/strict";
import test from "node:test";
import { parseBlockSpec } from "./test-inventory-block.ts";
import { RENAME } from "./test-inventory-drop-fixture.ts";
import { fixture, pair, passes, prove } from "./test-inventory-move-fixture.ts";

const BASE = `import { describe } from "./describe.mjs";

export class Runner {
  constructor(name) {
    this.name = name;
  }

  describe(prefix, suffix = "!") {
    return describe(this, prefix, suffix);
  }

  async run(options) {
    const label = this.name;
    const text = await this.describe(label, options);
    return text;
  }
}
`;

const head = (wrapper = "") => `import { prepare } from "./prepare.mjs";

export class Runner {
  constructor(name) {
    this.name = name;
  }
${wrapper}
  async run(options) {
    const text = await prepare(this, options);
    return text;
  }
}
`;

const PREPARE = (
  call = "describe(runner, label, options)",
) => `import { describe } from "./describe.mjs";

export async function prepare(runner, options) {
  const label = runner.name;
  const text = await ${call};
  return text;
}
`;

const FILES = {
  "cli.mjs": BASE,
  "describe.mjs": "export const describe = () => 1;\n",
};

function prepared(
  t: test.TestContext,
  files: Record<string, string>,
  extra: Parameters<typeof prove>[3] = {},
) {
  const f = fixture(t, FILES);
  f.write({ "cli.mjs": head(), "prepare.mjs": PREPARE(), ...files });
  return prove(
    f,
    [
      pair("cli.mjs", "prepare.mjs", {
        blocks: [parseBlockSpec("Runner.run: const label .. const text")],
        renames: RENAME,
        dropWrappers: ["Runner.describe"],
      }),
    ],
    [],
    extra,
  );
}

test("a block holding the last caller of a wrapper moves and drops it", (t) => {
  for (const extra of [{}, { stripTypes: true }]) {
    const { exitCode, output } = prepared(t, {}, extra);
    passes(output, exitCode, 2);
    assert.match(output, /\[dropped wrapper call\] this\.describe/);
    assert.match(output, /\[dropped wrapper\] Runner\.describe/);
  }
});

test("a block whose call changed, or a wrapper kept, fails", (t) => {
  const changed = prepared(t, {
    "prepare.mjs": PREPARE("describe(runner, options, label)"),
  });
  assert.equal(changed.exitCode, 1, changed.output);
  const kept = prepared(t, {
    "cli.mjs": head(
      '\n  describe(prefix, suffix = "!") {\n    return describe(this, prefix, suffix);\n  }\n',
    ),
  });
  assert.equal(kept.exitCode, 1, kept.output);
  assert.match(kept.output, /\[dropped wrapper kept\]/);
});

test("a caller of the wrapper left in the class fails", (t) => {
  const f = fixture(t, {
    ...FILES,
    "cli.mjs": BASE.replace(
      "  async run(",
      "  other() {\n    return this.describe(1);\n  }\n\n  async run(",
    ),
  });
  f.write({
    "cli.mjs": head().replace(
      "  async run(",
      "  other() {\n    return this.describe(1);\n  }\n\n  async run(",
    ),
    "prepare.mjs": PREPARE(),
  });
  const { exitCode, output } = prove(f, [
    pair("cli.mjs", "prepare.mjs", {
      blocks: [parseBlockSpec("Runner.run: const label .. const text")],
      renames: RENAME,
      dropWrappers: ["Runner.describe"],
    }),
  ]);
  assert.equal(exitCode, 1, output);
  assert.match(
    output,
    /\[wrapper still called\] Runner\.describe is read at cli\.mjs:/,
  );
});
