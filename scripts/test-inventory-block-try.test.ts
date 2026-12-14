// --block inside the try of a try (`runJob > try > try`, `> try > catch`,
// `> try > finally`): each clause of the one `try` directly inside the
// function's `try` is selected like the function's own `try` and `finally`, and
// a dotted `--rename stage=progress.stage` on an assignment target is accepted.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  ALL_PAIRS,
  BASE,
  BODY_PAIR,
  CATCH_PAIR,
  FILES,
  FINALLY_PAIR,
  STEP,
  head,
  proveTry,
} from "./test-inventory-block-try-fixture.ts";
import {
  fixture,
  lastLine,
  pair,
  passes,
} from "./test-inventory-move-fixture.ts";

const STRIP = [true, false] as const;
const selectors = [
  ["> try > try", BODY_PAIR, "body", "step.ts"],
  ["> try > catch", CATCH_PAIR, "catch", "failure.ts"],
  ["> try > finally", FINALLY_PAIR, "finally", "settle.ts"],
] as const;

for (const [path, selected, moved, file] of selectors) {
  for (const stripTypes of STRIP) {
    test(`a clause selected by ${path} passes, strip-types ${stripTypes}`, (t) => {
      const { exitCode, output } = proveTry(
        t,
        { "cli.mjs": head([moved]), [file]: FILES[file] },
        [selected],
        { stripTypes },
      );
      passes(output, exitCode, 1);
      assert.match(output, new RegExp(`block runJob ${path}: `));
      assert.match(output, /\[added call site\]/);
      assert.match(
        output,
        /\[applied rename\] stage -> progress\.stage \(1 occurrence\)/,
      );
    });
  }
}

test("the three inner clauses move together, each rename one advisory", (t) => {
  const { exitCode, output } = proveTry(
    t,
    { "cli.mjs": head(["body", "catch", "finally"]), ...FILES },
    ALL_PAIRS,
  );
  passes(output, exitCode, 3);
});

test("a dotted rename on an assignment target counts as one advisory, and one that matches nothing is an error", (t) => {
  const renamed = (from: string) =>
    proveTry(t, { "cli.mjs": head(["body"]), "step.ts": STEP }, [
      { ...BODY_PAIR, renames: [{ from, to: "progress.stage" }] },
    ]);
  const { exitCode, output } = renamed("stage");
  passes(output, exitCode, 1);
  assert.match(output, /\[applied rename\] stage -> progress\.stage/);
  assert.throws(() => renamed("phase"), /--rename phase matches nothing/);
});

test("a dotted rename whose head reads another property fails", (t) => {
  const { exitCode, output } = proveTry(
    t,
    {
      "cli.mjs": head(["body"]),
      "step.ts": STEP.replace("progress.stage", "progress.phase"),
    },
    [BODY_PAIR],
  );
  assert.equal(exitCode, 1, output);
  assert.match(lastLine(output) ?? "", /^RESULT: FAIL/);
  assert.match(output, /\+ step\.ts:\d+: .*progress\.phase = "running"/);
});

const bodyEdits: [string, string, string, RegExp][] = [
  ["try", "step.ts", STEP.replace("execute(options", "run(options"), /run\(/],
  [
    "catch",
    "failure.ts",
    FILES["failure.ts"].replace("throw error", "return error"),
    /\+ failure\.ts:\d+: .*return error/,
  ],
  [
    "finally",
    "settle.ts",
    FILES["settle.ts"].replace('"inner done"', '"finished"'),
    /\+ settle\.ts:\d+: .*"finished"/,
  ],
];
for (const [clause, file, edited, named] of bodyEdits) {
  test(`a changed ${clause} body fails`, (t) => {
    const selected = {
      try: BODY_PAIR,
      catch: CATCH_PAIR,
      finally: FINALLY_PAIR,
    }[clause as "try" | "catch" | "finally"];
    const { exitCode, output } = proveTry(
      t,
      {
        "cli.mjs": head([clause === "try" ? "body" : (clause as "catch")]),
        ...FILES,
        [file]: edited,
      },
      [selected],
    );
    assert.equal(exitCode, 1, output);
    assert.match(lastLine(output) ?? "", /^RESULT: FAIL/);
    assert.match(output, named);
  });
}

const sources: [string, string, RegExp][] = [
  [
    "a changed outer finally",
    head(["body"]).replace('"outer done"', '"done"'),
    /\+ cli\.mjs:\d+: .*"done"/,
  ],
  [
    "a changed statement before the inner try",
    head(["body"]).replace('log("start")', 'log("begin")'),
    /\+ cli\.mjs:\d+: .*"begin"/,
  ],
  [
    "a changed inner catch the block does not select",
    head(["body"]).replace('log("failed", stage, error)', 'log("x", error)'),
    /\+ cli\.mjs:\d+: .*log\("x", error\)/,
  ],
  [
    "an added statement in the selected list",
    head(["body"]).replace("      return await runStep", "      audit();\n$&"),
    /\+ cli\.mjs:\d+: +audit\(\);/,
  ],
  [
    "a call site that drops the return",
    head(["body"]).replace("return await runStep", "await runStep"),
    /block without call site/,
  ],
];
for (const [title, source, named] of sources) {
  test(`${title} in the source function fails`, (t) => {
    const { exitCode, output } = proveTry(
      t,
      { "cli.mjs": source, "step.ts": STEP },
      [BODY_PAIR],
    );
    assert.equal(exitCode, 1, output);
    assert.match(output, named);
  });
}

test("a path that names a clause the try lacks, or a try the body lacks, is an error that says so", (t) => {
  const run =
    (base: string, selected = CATCH_PAIR) =>
    () =>
      proveTry(t, { "cli.mjs": base, ...FILES }, [selected], { base });
  const noCatch = BASE.replace(/ {4}\} catch[\s\S]*?(?= {4}\} finally)/, "");
  assert.throws(
    run(noCatch),
    /block path `runJob > try > catch`: the try block of runJob in cli\.mjs has no catch clause/,
  );
  const noFinally = BASE.replace(
    / {4}\} finally \{[\s\S]*?\n {4}\}\n/,
    "    }\n",
  );
  assert.throws(
    run(noFinally, FINALLY_PAIR),
    /block path `runJob > try > finally`: the try block of runJob in cli\.mjs has no finally clause/,
  );
  const flat =
    "export function runJob(log) {\n  try {\n    log();\n  } finally {\n    log();\n  }\n}\n";
  assert.throws(
    run(flat, BODY_PAIR),
    /block path `runJob > try > try`: the try block of runJob in cli\.mjs has no try statement/,
  );
  assert.throws(
    run("export function runJob(log) {\n  log();\n}\n", BODY_PAIR),
    /block path `runJob > try > try`: the body of runJob in cli\.mjs has no try statement/,
  );
  const twice = BASE.replace(
    '    log("start");\n',
    "    try {\n      log();\n    } catch (e) {\n      log(e);\n    }\n",
  );
  assert.throws(
    run(twice, BODY_PAIR),
    /the try block of runJob in cli\.mjs has 2 try statements/,
  );
});

test("a block of the function's try and a deeper block select one list each", (t) => {
  const announce = pair("cli.mjs", "announce.ts", {
    blocks: [
      {
        symbol: "runJob",
        within: "try",
        first: 'log("start")',
        last: 'log("start")',
      },
    ],
  });
  const module = 'export function announce(log: Log) {\n  log("start");\n}\n';
  const files = {
    "cli.mjs": head(["body"]).replace(
      '    log("start");\n',
      "    announce(log);\n",
    ),
    "step.ts": STEP,
    "announce.ts": module,
  };
  const { exitCode, output } = proveTry(t, files, [announce, BODY_PAIR]);
  passes(output, exitCode, 1);
  const edited = proveTry(
    t,
    { ...files, "cli.mjs": files["cli.mjs"].replace('"outer done"', '"done"') },
    [announce, BODY_PAIR],
  );
  assert.equal(edited.exitCode, 1, edited.output);
});

test("a deeper block may not lie in a run that selects the whole inner try", (t) => {
  const whole = pair("cli.mjs", "whole.ts", {
    blocks: [
      { symbol: "runJob", within: "try", first: "try {", last: "try {" },
    ],
  });
  assert.throws(
    () =>
      proveTry(
        t,
        { "cli.mjs": head(["body"]), "step.ts": STEP, "whole.ts": "" },
        [whole, BODY_PAIR],
      ),
    /overlapping --block selections in runJob in cli\.mjs/,
  );
});

test("the command line takes the nested paths and a dotted --rename", (t) => {
  const f = fixture(t, { "cli.mjs": BASE });
  f.write({ "cli.mjs": head(["catch"]), "failure.ts": FILES["failure.ts"] });
  const run = (...extra: string[]) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./test-inventory.ts", import.meta.url)),
        ...["--base", "HEAD", "--strip-types"],
        ...["--pair", "cli.mjs=failure.ts"],
        ...["--block", 'runJob > try > catch: log("failed" .. throw error;'],
        ...extra,
      ],
      { cwd: f.root, encoding: "utf8" },
    );
  const ok = run("--rename", "stage=progress.stage");
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(lastLine(ok.stdout), "RESULT: PASS (1 advisory)");
  const strict = run("--rename", "stage=progress.stage", "--no-advisory");
  assert.equal(strict.status, 1, strict.stdout + strict.stderr);
  const unrenamed = run();
  assert.equal(unrenamed.status, 1, unrenamed.stdout + unrenamed.stderr);
  const nothing = run("--rename", "phase=progress.stage");
  assert.equal(nothing.status, 2);
  assert.match(nothing.stderr, /--rename phase matches nothing in the block/);
});
