// Under `--strip-types` a runtime difference inside a moved method fails
// (#607), as it does for a block. What the docs tolerate or erase stays
// advisory. `--drop-method` and constructors: the gate-members test file.
import assert from "node:assert/strict";
import test from "node:test";
import { fixture, pair, passes, prove } from "./test-inventory-move-fixture.ts";

const RENAME = [{ from: "this", to: "runner" }];
const STRIP = { stripTypes: true };

/** One method of a class at base, and its head function in a typed module. */
function method(
  t: test.TestContext,
  base: { params?: string; body: string; args?: string },
  head: { params?: string; body: string; top?: string },
) {
  const { params = "turn", args = params } = base;
  const f = fixture(t, {
    "cli.mjs": `export class Runner {
  run(${params}) {
    ${base.body}
  }
}
`,
  });
  f.write({
    "cli.mjs": `import { run } from "./run.ts";

export class Runner {
  run(${params}) {
    return run(this, ${args});
  }
}
`,
    "run.ts": `${head.top ?? ""}export function run(runner${head.params ?? `, ${params}`}) {
  ${head.body}
}
`,
  });
  return prove(
    f,
    [
      pair("cli.mjs", "run.ts", {
        symbols: ["Runner.run"],
        // A rename that matches nothing is an error.
        renames: base.body.includes("this") ? RENAME : [],
      }),
    ],
    [],
    STRIP,
  );
}

const BASE = "const name = this.name;\n    log(name, turn);\n    return name;";
const HEAD = "const name = runner.name;\n  log(name, turn);\n  return name;";

test("an unchanged typed method passes under --strip-types", (t) => {
  const { exitCode, output } = method(
    t,
    { body: BASE },
    { body: HEAD, params: ", turn: string" },
  );
  passes(output, exitCode, 1);
});

test("a changed, dropped or inserted statement in a moved method fails and names its line", (t) => {
  const changes: Record<string, string> = {
    changed: HEAD.replace("log(name, turn)", "log(name, turn, 1)"),
    dropped: HEAD.replace("  log(name, turn);\n", ""),
    inserted: HEAD.replace("return name;", "log(turn);\n  return name;"),
    reordered: HEAD.replace(
      "const name = runner.name;\n  log(name, turn);",
      "log(turn);\n  const name = runner.name;",
    ),
    "a changed literal": HEAD.replace("return name;", 'return "name";'),
  };
  for (const [what, body] of Object.entries(changes)) {
    const { exitCode, output } = method(t, { body: BASE }, { body });
    assert.equal(exitCode, 1, `${what}\n${output}`);
    assert.match(output, /RESULT: FAIL/);
    assert.doesNotMatch(output, /\[runtime difference/);
    // The failing difference names the statement and its line.
    assert.match(output, /\n\s+[-+] (cli\.mjs|run\.ts):\d+: /, what);
  }
});

test("a changed parameter default or an erased one that is not typed away fails", (t) => {
  const base = { params: "turn, { extra = 1 } = {}", args: "turn, { extra }" };
  const same = method(
    t,
    { ...base, body: BASE },
    {
      params: ", turn: string, { extra = 1 }: { extra?: number } = {}",
      body: HEAD,
    },
  );
  passes(same.output, same.exitCode, 1);
  const changed = method(
    t,
    { ...base, body: BASE },
    {
      params: ", turn: string, { extra = 2 }: { extra?: number } = {}",
      body: HEAD,
    },
  );
  assert.equal(changed.exitCode, 1, changed.output);
  assert.match(changed.output, /\[(changed|removed|added)\]/);
});

test("a difference outside the moved method stays advisory", (t) => {
  const { exitCode, output } = method(
    t,
    { body: BASE },
    {
      body: HEAD,
      top: "const helper = 1;\n",
    },
  );
  passes(output, exitCode, 2);
  assert.match(output, /runtime difference: added/);
});

// Each artefact the docs list as tolerated or erased stays advisory.
const ARTEFACTS: {
  name: string;
  base: string;
  head: string;
  expect: RegExp;
  baseParams?: string;
  headParams?: string;
  args?: string;
  top?: string;
}[] = [
  {
    name: "the declared rename",
    base: BASE,
    head: HEAD,
    expect: /\[applied rename\] this -> runner/,
  },
  {
    name: "a definite assignment `let x!: T`",
    base: "let value;\n    value = turn;\n    return value;",
    head: "let value!: string;\n  value = turn;\n  return value;",
    expect: /\[erased non-null assertion\] run\.ts:\d+: let value!: string;/,
  },
  {
    name: "a non-null assertion",
    base: "return turn.name;",
    head: "return turn.name!;",
    expect: /\[erased non-null assertion\]/,
  },
  {
    name: "a satisfies",
    base: "const options = { a: 1 };\n    return options;",
    head: "const options = { a: 1 } satisfies { a: number };\n  return options;",
    expect: /\[erased satisfies\]/,
  },
  {
    name: "the parentheses of a cast",
    base: "return turn.length;",
    head: "return (turn as string).length;",
    expect: /\[erased cast parentheses\]/,
  },
  {
    name: "an arrow body `=> (c ? a : b)` written without parentheses",
    base: "return turn.map((x) => (x ? 1 : 2));",
    head: "return turn.map((x) => x ? 1 : 2);",
    expect: /\[normalized redundant parentheses\] cli\.mjs:\d+: removed/,
  },
  {
    name: "the grouping a cast needs, `(a || b) as T`",
    base: "const out = turn || 1;\n    return out;",
    head: "const out = (turn || 1) as string;\n  return out;",
    expect: /\[normalized redundant parentheses\] run\.ts:\d+: added/,
  },
  {
    name: "typed parameters, defaults and destructuring",
    base: "return extra;",
    head: "return extra;",
    baseParams: "turn, { extra = 1 } = {}, ...rest",
    headParams:
      ", turn: string, { extra = 1 }: { extra?: number } = {}, ...rest: string[]",
    args: "turn, { extra }, ...rest",
    expect: /RESULT: PASS\n$/,
  },
  {
    name: "a trailing comma a break adds",
    base: "return join(turn, 1);",
    head: "return join(\n    turn,\n    1,\n  );",
    expect: /\[normalized trailing comma\] run\.ts:\d+: added in the head/,
  },
  {
    name: "an added comment",
    base: "return turn;",
    head: "// The turn, as it was.\n  return turn;",
    expect: /\[comment\]|tolerated: .*1 comment/,
  },
  {
    name: "an added export and an added import",
    base: "return turn;",
    head: "return turn;",
    top: 'import { log } from "./log.mjs";\n',
    expect: /\[added export\]/,
  },
];

for (const item of ARTEFACTS) {
  test(`${item.name} stays advisory under --strip-types`, (t) => {
    const { exitCode, output } = method(
      t,
      { params: item.baseParams, body: item.base, args: item.args },
      { params: item.headParams, body: item.head, top: item.top },
    );
    assert.equal(exitCode, 0, output);
    assert.match(output, /RESULT: PASS( \(\d+ advisory\))?\n?$/);
    assert.match(output, item.expect);
    assert.doesNotMatch(output, /\[(changed|removed|added|moved)\]\n/);
  });
}

test("parentheses a method's runtime depends on still fail under --strip-types", (t) => {
  const changes: [string, string, string][] = [
    [
      "an arrow body that is an object",
      "return turn.map((x) => ({ x }));",
      "return turn.map((x) => { x });",
    ],
    ["a sequence", "return (turn, 1);", "return turn, 1;"],
    ["an optional chain", "return (turn?.a).b;", "return turn?.a.b;"],
    ["precedence", "return (turn + 1) * 2;", "return turn + 1 * 2;"],
  ];
  for (const [what, base, head] of changes) {
    for (const [from, to] of [
      [base, head],
      [head, base],
    ] as const) {
      const { exitCode, output } = method(t, { body: from }, { body: to });
      assert.equal(exitCode, 1, `${what}\n${output}`);
      assert.match(output, /RESULT: FAIL/, what);
    }
  }
});
