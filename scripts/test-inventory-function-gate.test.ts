// Under `--strip-types` a runtime difference inside a moved top-level
// `--symbol` function fails (#627), as it does for a moved method (#607): the
// declaration forms and the `const` bound to an arrow or function expression.
// What the docs tolerate or erase stays advisory, and so do constants, classes
// and a whole-file pair.
import assert from "node:assert/strict";
import test from "node:test";
import { fixture, pair, passes, prove } from "./test-inventory-move-fixture.ts";

const STRIP = { stripTypes: true };
const LINE = /\n\s+[-+] (cli\.mjs|run\.ts):\d+: /;

type Form = (params: string, body: string) => string;

/** The covered forms of a top-level function named `run`, unexported. */
const FORMS: Record<string, Form> = {
  function: (p, b) => `function run(${p}) {\n  ${b}\n}\n`,
  "async function": (p, b) => `async function run(${p}) {\n  ${b}\n}\n`,
  generator: (p, b) => `function* run(${p}) {\n  ${b}\n}\n`,
  "const arrow": (p, b) => `const run = (${p}) => {\n  ${b}\n};\n`,
  "const async arrow": (p, b) => `const run = async (${p}) => {\n  ${b}\n};\n`,
  "const function expression": (p, b) =>
    `const run = function (${p}) {\n  ${b}\n};\n`,
};
const ARROW = FORMS["const arrow"]!;

const KEEP = "export function keep() {\n  return 1;\n}\n";

type Side = { params?: string; body: string; top?: string; exported?: boolean };

/** `run` moves from cli.mjs to a typed run.ts; cli.mjs keeps `keep`. */
function moved(t: test.TestContext, form: Form, base: Side, head: Side) {
  const declare = (side: Side, params: string) =>
    `${side.top ?? ""}${side.exported === false ? "" : "export "}${form(params, side.body)}`;
  const params = base.params ?? "turn";
  const f = fixture(t, { "cli.mjs": `${declare(base, params)}\n${KEEP}` });
  f.write({
    "cli.mjs": KEEP,
    "run.ts": declare(head, head.params ?? params),
  });
  return prove(f, [pair("cli.mjs", "run.ts", { symbols: ["run"] })], [], STRIP);
}

const BASE = "const name = turn.name;\n  log(name, turn);\n  return name;";

test("an unchanged typed function passes under --strip-types, in every covered form", (t) => {
  for (const [what, form] of Object.entries(FORMS)) {
    const { exitCode, output } = moved(
      t,
      form,
      { body: BASE },
      { body: BASE, params: "turn: { name: string }" },
    );
    assert.equal(exitCode, 0, `${what}\n${output}`);
    passes(output, exitCode);
  }
});

test("a changed, dropped, inserted or reordered statement in a moved function fails and names its line, in every covered form", (t) => {
  const changes: Record<string, string> = {
    changed: BASE.replace("log(name, turn)", "log(name, turn, 1)"),
    dropped: BASE.replace("  log(name, turn);\n", ""),
    inserted: BASE.replace("return name;", "log(turn);\n  return name;"),
    reordered: BASE.replace(
      "const name = turn.name;\n  log(name, turn);",
      "log(name, turn);\n  const name = turn.name;",
    ),
    "a changed literal": BASE.replace("return name;", 'return "name";'),
  };
  for (const [form, write] of Object.entries(FORMS)) {
    for (const [what, body] of Object.entries(changes)) {
      const { exitCode, output } = moved(t, write, { body: BASE }, { body });
      const label = `${form}, ${what}\n${output}`;
      assert.equal(exitCode, 1, label);
      assert.match(output, /RESULT: FAIL/, label);
      assert.doesNotMatch(output, /\[runtime difference/, label);
      assert.match(output, LINE, label);
    }
  }
});

test("a changed parameter list or default in a moved function fails, in every covered form", (t) => {
  const params = "turn, { extra = 1 } = {}";
  const typed = (extra: string) =>
    `turn: string, { extra = ${extra} }: { extra?: number } = {}`;
  for (const [form, write] of Object.entries(FORMS)) {
    const same = moved(
      t,
      write,
      { params, body: BASE },
      {
        params: typed("1"),
        body: BASE,
      },
    );
    passes(same.output, same.exitCode);
    for (const [what, head] of Object.entries({
      "a changed default": typed("2"),
      "an added parameter": `${typed("1")}, more: number`,
      "a dropped parameter": "turn: string",
    })) {
      const { exitCode, output } = moved(
        t,
        write,
        { params, body: BASE },
        {
          params: head,
          body: BASE,
        },
      );
      const label = `${form}, ${what}\n${output}`;
      assert.equal(exitCode, 1, label);
      assert.doesNotMatch(output, /\[runtime difference/, label);
      assert.match(output, LINE, label);
    }
  }
});

test("a difference outside the moved function stays advisory", (t) => {
  for (const form of [FORMS.function!, ARROW]) {
    const { exitCode, output } = moved(
      t,
      form,
      { body: BASE },
      { body: BASE, top: "const helper = 1;\n" },
    );
    passes(output, exitCode, 1);
    assert.match(output, /runtime difference: added/);
  }
});

// Each artefact the docs list as tolerated or erased stays advisory. A declared
// rename needs a --block or a class method on the pair, so a pair of top-level
// functions has none (test-inventory-block-selection.test.ts).
const ARTEFACTS: {
  name: string;
  base: Side;
  head: Side;
  expect: RegExp;
}[] = [
  {
    name: "a definite assignment `let x!: T`",
    base: { body: "let value;\n  value = turn;\n  return value;" },
    head: { body: "let value!: string;\n  value = turn;\n  return value;" },
    expect: /\[erased non-null assertion\] run\.ts:\d+: let value!: string;/,
  },
  {
    name: "a non-null assertion",
    base: { body: "return turn.name;" },
    head: { body: "return turn.name!;" },
    expect: /\[erased non-null assertion\]/,
  },
  {
    name: "a satisfies",
    base: { body: "const options = { a: 1 };\n  return options;" },
    head: {
      body: "const options = { a: 1 } satisfies { a: number };\n  return options;",
    },
    expect: /\[erased satisfies\]/,
  },
  {
    name: "the parentheses of a cast",
    base: { body: "return turn.length;" },
    head: { body: "return (turn as string).length;" },
    expect: /\[erased cast parentheses\]/,
  },
  {
    name: "an arrow body `=> (c ? a : b)` written without parentheses",
    base: { body: "return turn.map((x) => (x ? 1 : 2));" },
    head: { body: "return turn.map((x) => x ? 1 : 2);" },
    expect: /\[normalized redundant parentheses\] cli\.mjs:\d+: removed/,
  },
  {
    name: "the grouping a cast needs, `(a || b) as T`",
    base: { body: "const out = turn || 1;\n  return out;" },
    head: { body: "const out = (turn || 1) as string;\n  return out;" },
    expect: /\[normalized redundant parentheses\] run\.ts:\d+: added/,
  },
  {
    name: "typed parameters, defaults and destructuring",
    base: {
      params: "turn, { extra = 1 } = {}, ...rest",
      body: "return extra;",
    },
    head: {
      params:
        "turn: string, { extra = 1 }: { extra?: number } = {}, ...rest: string[]",
      body: "return extra;",
    },
    expect: /RESULT: PASS\n?$/,
  },
  {
    name: "a trailing comma a break adds",
    base: { body: "return join(turn, 1);" },
    head: { body: "return join(\n    turn,\n    1,\n  );" },
    expect: /\[normalized trailing comma\] run\.ts:\d+: added in the head/,
  },
  {
    name: "an added comment",
    base: { body: "return turn;" },
    head: { body: "// The turn, as it was.\n  return turn;" },
    expect: /\[comment\]|tolerated: .*1 comment/,
  },
  {
    name: "an added export and an added import",
    base: { body: "return turn;", exported: false },
    head: { body: "return turn;", top: 'import { log } from "./log.mjs";\n' },
    expect: /\[added export\]/,
  },
];

for (const item of ARTEFACTS) {
  test(`${item.name} stays advisory in a moved function under --strip-types`, (t) => {
    for (const form of [FORMS.function!, ARROW]) {
      const { exitCode, output } = moved(t, form, item.base, item.head);
      assert.equal(exitCode, 0, output);
      assert.match(output, /RESULT: PASS( \(\d+ advisory\))?\n?$/);
      assert.match(output, item.expect);
      assert.doesNotMatch(output, /\[(changed|removed|added|moved)\]\n/);
    }
  });
}

test("a constant, a const bound to a call, a class and a whole-file pair stay advisory", (t) => {
  const cases: Record<string, Form> = {
    constant: () => "const run = 1;\n",
    "a const bound to a call": (_p, b) =>
      `const run = wrap((turn) => {\n  ${b}\n});\n`,
    "a class": (_p, b) => `class run {\n  go(turn) {\n    ${b}\n  }\n}\n`,
  };
  const changed = BASE.replace("log(name, turn)", "log(name, turn, 1)");
  for (const [what, form] of Object.entries(cases)) {
    const head = what === "constant" ? () => "const run = 2;\n" : form;
    const f = fixture(t, {
      "cli.mjs": `export ${form("turn", BASE)}\n${KEEP}`,
    });
    f.write({ "cli.mjs": KEEP, "run.ts": `export ${head("turn", changed)}` });
    const pairs = [pair("cli.mjs", "run.ts", { symbols: ["run"] })];
    const { exitCode, output } = prove(f, pairs, [], STRIP);
    assert.equal(exitCode, 0, `${what}\n${output}`);
    assert.match(output, /runtime difference: /, what);
  }
  const f = fixture(t, {
    "run.mjs": `export ${FORMS.function!("turn", BASE)}`,
  });
  f.move("run.mjs", "run.ts");
  f.write({ "run.ts": `export ${FORMS.function!("turn", changed)}` });
  const { exitCode, output } = prove(f, [pair("run.mjs", "run.ts")], [], STRIP);
  assert.equal(exitCode, 0, output);
  assert.match(output, /runtime difference: /);
});
