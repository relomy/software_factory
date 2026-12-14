// --block inside a try (`runTask > try: <first> .. <last>`): the run of
// statements is selected from the body of the function's one `try`, and the
// source function is compared with the base function minus the block, including
// the `catch` and `finally` clauses and the statements around the block.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BASE,
  BLOCK,
  CALL,
  FACTORY,
  HEAD,
  MODULE,
  STEP_BASE,
  STEP_BLOCK,
  STEP_CALL,
  STEP_MODULE,
  factoryPair,
  nested,
  stepHead,
} from "./test-inventory-block-nested-fixture.ts";
import { lastLine, pair, passes } from "./test-inventory-move-fixture.ts";

const STRIP = [true, false] as const;

for (const stripTypes of STRIP) {
  test(`closures moved out of a try into a typed factory pass, strip-types ${stripTypes}`, (t) => {
    const { exitCode, output } = nested(
      t,
      { "cli.mjs": HEAD, "recorders.ts": MODULE },
      [factoryPair()],
      { stripTypes },
    );
    passes(output, exitCode);
    assert.match(
      output,
      /block runTask > try: const recordStart = \.\. const recordStop =/,
    );
    assert.match(output, /\[added call site\]/);
  });
}

const edits: [string, (module: string) => string, RegExp][] = [
  [
    "a changed comparison",
    (m) => m.replace("name === label", "name !== label"),
    /\+ recorders\.ts:\d+: +if \(name !== label\)/,
  ],
  [
    "a dropped statement",
    (m) => m.replace(/ {2}const recordStop = [\s\S]*?\};\n/, ""),
    /- cli\.mjs:\d+: +const recordStop = /,
  ],
  [
    "two reordered statements",
    (m) => {
      const [, start = "", stop = ""] =
        /( {2}const recordStart = [\s\S]*?\};\n)( {2}const recordStop = [\s\S]*?\};\n)/.exec(
          m,
        ) ?? [];
      return m.replace(start + stop, stop + start);
    },
    /- cli\.mjs:\d+: +const (recordStart|recordStop) = /,
  ],
];

for (const [title, edit, named] of edits) {
  for (const stripTypes of STRIP) {
    test(`${title} in the moved block fails, strip-types ${stripTypes}`, (t) => {
      const { exitCode, output } = nested(
        t,
        { "cli.mjs": HEAD, "recorders.ts": edit(MODULE) },
        [factoryPair()],
        { stripTypes },
      );
      assert.equal(exitCode, 1, output);
      assert.match(lastLine(output) ?? "", /^RESULT: FAIL/);
      assert.match(output, named);
    });
  }
}

const RUN_LINE =
  "    const result = await execute(options, recordStart, recordStop);\n";
const sources: [string, string, RegExp][] = [
  [
    "a call site outside the original slot",
    FACTORY +
      HEAD.slice(FACTORY.length)
        .replace(CALL, "")
        .replace(RUN_LINE, RUN_LINE + CALL),
    /block without call site|\[added\]/,
  ],
  [
    "a second added statement in the nested list",
    HEAD.replace(CALL, `${CALL}    audit();\n`),
    /\+ cli\.mjs:\d+: +audit\(\);/,
  ],
  [
    "a changed catch clause",
    HEAD.replace('log("failed", error)', 'log("fail", error)'),
    /\+ cli\.mjs:\d+: .*log\("fail", error\)/,
  ],
  [
    "a changed finally clause",
    HEAD.replace('log("done", label)', 'log("finished", label)'),
    /\+ cli\.mjs:\d+: .*log\("finished", label\)/,
  ],
  [
    "a changed statement before the try",
    HEAD.replace("const label = options.label;", "const label = options.name;"),
    /\+ cli\.mjs:\d+: +const label = options\.name;/,
  ],
  [
    "a changed statement after the block in the nested list",
    HEAD.replace(
      "return await finish(result);",
      "return await finish(options);",
    ),
    /\+ cli\.mjs:\d+: +return await finish\(options\);/,
  ],
];

for (const [title, head, named] of sources) {
  test(`${title} fails`, (t) => {
    const { exitCode, output } = nested(
      t,
      { "cli.mjs": head, "recorders.ts": MODULE },
      [factoryPair()],
    );
    assert.equal(exitCode, 1, output);
    assert.match(lastLine(output) ?? "", /^RESULT: FAIL/);
    assert.match(output, named);
  });
}

test("return await as the call site passes where the original return was awaited", (t) => {
  const { exitCode, output } = nested(
    t,
    { "cli.mjs": stepHead(STEP_CALL), "step.ts": STEP_MODULE },
    [pair("cli.mjs", "step.ts", { blocks: [STEP_BLOCK] })],
    { base: STEP_BASE },
  );
  passes(output, exitCode);
  assert.match(output, /\[added call site\]/);
});

for (const [title, call] of [
  [
    "a return without await",
    "    return runStep(options, recordStart, recordStop);\n",
  ],
  [
    "an await that is not returned",
    "    await runStep(options, recordStart, recordStop);\n",
  ],
  [
    "a result that is bound, not returned",
    "    const done = await runStep(options, recordStart, recordStop);\n",
  ],
] as const) {
  test(`${title} fails where the original return was awaited`, (t) => {
    const { exitCode, output } = nested(
      t,
      { "cli.mjs": stepHead(call), "step.ts": STEP_MODULE },
      [pair("cli.mjs", "step.ts", { blocks: [STEP_BLOCK] })],
      { base: STEP_BASE },
    );
    assert.equal(exitCode, 1, output);
    assert.match(output, /block without call site/);
  });
}

test("a call site that returns where the block did not fails: the statements after it would never run", (t) => {
  const head = HEAD.replace(CALL, "    return makeRecorders(log, label);\n");
  const { exitCode, output } = nested(
    t,
    { "cli.mjs": head, "recorders.ts": MODULE },
    [factoryPair()],
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /block without call site/);
});

test("two blocks of the same nested list pass", (t) => {
  const module = `export function makeStart(log: Log) {
  const recordStart = (name) => {
    log("start", name);
  };
  return recordStart;
}

export function makeStop(log: Log, label: string) {
  const recordStop = (name) => {
    if (name === label) log("stop", name);
  };
  return recordStop;
}
`;
  const head = HEAD.replace(
    CALL,
    "    const recordStart = makeStart(log);\n    const recordStop = makeStop(log, label);\n",
  ).replace("makeRecorders", "makeStart, makeStop");
  const { exitCode, output } = nested(
    t,
    { "cli.mjs": head, "recorders.ts": module },
    [
      pair("cli.mjs", "recorders.ts", {
        blocks: [
          { ...BLOCK, last: "const recordStart =" },
          { ...BLOCK, first: "const recordStop =" },
        ],
      }),
    ],
  );
  passes(output, exitCode);
  assert.equal(output.match(/\[added call site\]/g)?.length, 2, output);
});

test("a nested block and a --symbol pair on one head file pass, in either pair order", (t) => {
  const describe =
    "export function describe(options) {\n  return options.label;\n}\n";
  const orders = [
    [pair("cli.mjs", "recorders.ts", { symbols: ["describe"] }), factoryPair()],
    [factoryPair(), pair("cli.mjs", "recorders.ts", { symbols: ["describe"] })],
  ];
  for (const pairs of orders) {
    const { exitCode, output } = nested(
      t,
      { "cli.mjs": HEAD, "recorders.ts": `${describe}\n${MODULE}` },
      pairs,
      { base: `${describe}\n${BASE}` },
    );
    passes(output, exitCode);
    assert.match(output, /move proof: 2 pairs, 0 differences/);
  }
});
