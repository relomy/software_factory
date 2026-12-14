// Moving whole class methods into functions of a leading `runner` parameter:
// `--symbol <Class>.<method>` with `--rename this=runner`, the wrapper the class
// keeps, and what must still fail.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  CLASS_BASE,
  FILES,
  METHODS,
  RENAME,
  classHead,
  moved,
} from "./test-inventory-method-fixture.ts";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const CLI = fileURLToPath(new URL("./test-inventory.ts", import.meta.url));

test("methods moved into functions of runner pass, with the wrappers and one advisory per rename", (t) => {
  const { exitCode, output } = moved(t, {});
  passes(output, exitCode, 1);
  assert.match(
    output,
    /pair 1: cli\.mjs \(symbols Runner\.describe, Runner\.capture\)/,
  );
  assert.match(output, /\[tolerated wrapper\] Runner\.describe/);
  assert.match(output, /\[tolerated wrapper\] Runner\.capture/);
  assert.match(output, /\[applied rename\] this -> runner \(3 occurrences\)/);
  assert.match(output, /\[added import\] \.\/methods\.mjs/);
  assert.match(output, /move proof: 1 pair, 0 differences/);
  assert.doesNotMatch(output, /shadows/);
});

test("a changed method body fails", (t) => {
  const { exitCode, output } = moved(t, {
    "methods.mjs": METHODS.replace("${suffix}", "${suffix}${prefix}"),
  });
  assert.equal(exitCode, 1, output);
  assert.match(lastLine(output)!, /^RESULT: FAIL \(exit 1\)/);
  assert.match(output, /\[(changed|added)\]/);
});

test("a method the class does not have is an error naming it", (t) => {
  assert.throws(
    () => moved(t, {}, ["Runner.missing"]),
    /method Runner\.missing is not a member of class Runner in cli\.mjs/,
  );
  assert.throws(
    () => moved(t, {}, ["Nothing.describe"]),
    /class Nothing is not declared at top level in cli\.mjs/,
  );
});

test("a member that is not a plain method cannot be selected", (t) => {
  const base = `export class Runner {
  static make() {
    return new Runner();
  }

  get size() {
    return 1;
  }

  field = 1;
}
`;
  const f = fixture(t, { "cli.mjs": base });
  f.write({ "cli.mjs": base, "m.mjs": "export const a = 1;\n" });
  for (const name of ["make", "size", "field"]) {
    assert.throws(
      () =>
        prove(f, [pair("cli.mjs", "m.mjs", { symbols: [`Runner.${name}`] })]),
      name === "field" ? /is not a plain method/ : /is not a plain method/,
    );
  }
});

test("--rename this=runner counts as one advisory and fails under --no-advisory", (t) => {
  const { exitCode, output } = moved(t, {}, undefined, { noAdvisory: true });
  assert.equal(exitCode, 1, output);
  assert.match(lastLine(output)!, /RESULT: FAIL \(exit 1\): .*1 advisory/);
});

test("a rename that matches nothing, or this left unrenamed, is reported", (t) => {
  const f = fixture(t, FILES);
  f.write({ "cli.mjs": classHead(), "methods.mjs": METHODS });
  assert.throws(
    () =>
      prove(f, [
        pair("cli.mjs", "methods.mjs", {
          symbols: ["Runner.describe", "Runner.capture"],
          renames: [...RENAME, { from: "that", to: "other" }],
        }),
      ]),
    /--rename that matches nothing/,
  );
  const bare = prove(f, [
    pair("cli.mjs", "methods.mjs", { symbols: ["Runner.describe"] }),
  ]);
  assert.equal(bare.exitCode, 1, bare.output);
  assert.match(bare.output, /\[this left in a moved method\]/);
});

test("this inside a nested function cannot be renamed by rule", (t) => {
  const base = `export class Runner {
  each(items) {
    return items.map(function (item) {
      return this.name + item;
    });
  }
}
`;
  const f = fixture(t, { "cli.mjs": base });
  f.write({
    "cli.mjs": `import { each } from "./m.mjs";

export class Runner {
  each(items) {
    return each(this, items);
  }
}
`,
    "m.mjs": `export function each(runner, items) {
  return items.map(function (item) {
    return runner.name + item;
  });
}
`,
  });
  const { exitCode, output } = prove(f, [
    pair("cli.mjs", "m.mjs", { symbols: ["Runner.each"], renames: RENAME }),
  ]);
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[this in a nested function or class\]/);
});

test("a method with no parameters and an async generator move", (t) => {
  const base = `export class Bag {
  size() {
    return this.items.length;
  }

  async *each() {
    yield* this.items;
  }
}
`;
  const f = fixture(t, { "cli.mjs": base });
  f.write({
    "cli.mjs": `import { each, size } from "./bag.mjs";

export class Bag {
  size() {
    return size(this);
  }

  async *each() {
    return each(this);
  }
}
`,
    "bag.mjs": `export function size(runner) {
  return runner.items.length;
}

export async function* each(runner) {
  yield* runner.items;
}
`,
  });
  const { exitCode, output } = prove(f, [
    pair("cli.mjs", "bag.mjs", {
      symbols: ["Bag.size", "Bag.each"],
      renames: RENAME,
    }),
  ]);
  passes(output, exitCode, 1);
});

test("the command line selects methods and top-level symbols together", (t) => {
  const base = `${CLASS_BASE}
export function helper(value) {
  return value;
}
`;
  const f = fixture(t, { ...FILES, "cli.mjs": base });
  f.write({
    "cli.mjs": classHead().replace(
      "export class Runner",
      'import { helper } from "./methods.mjs";\n\nexport class Runner',
    ),
    "methods.mjs": `${METHODS}
export function helper(value) {
  return value;
}
`,
  });
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        CLI,
        "--base",
        "HEAD",
        "--summary",
        "--pair",
        "cli.mjs=methods.mjs",
        ...args,
      ],
      { cwd: f.root, encoding: "utf8" },
    );
  const ok = run(
    "--symbol",
    "helper",
    "--symbol",
    "Runner.describe",
    "--symbol",
    "Runner.capture",
    "--rename",
    "this=runner",
  );
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(lastLine(ok.stdout), "RESULT: PASS (1 advisory)");
  const bare = run("--symbol", "helper", "--rename", "this=runner");
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /--rename needs a --block on the same --pair/);
});

test("an import named like a class member is not an import that shadows a name the base uses", (t) => {
  const f = fixture(t, FILES);
  f.write({
    "cli.mjs": classHead().replace(
      'import { capture, describe } from "./methods.mjs";',
      'import { capture, describe } from "./methods.mjs";\nimport { read } from "./reader.mjs";',
    ),
    "methods.mjs": METHODS,
    "reader.mjs": "export const read = () => 1;\n",
  });
  const { output } = prove(f, [
    pair("cli.mjs", "methods.mjs", {
      symbols: ["Runner.describe", "Runner.capture"],
      renames: RENAME,
    }),
  ]);
  assert.doesNotMatch(output, /import shadows a name the base uses/);
  assert.match(output, /\[added import\] \.\/reader\.mjs/);
});
