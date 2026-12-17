// How a block is selected: the report label, the anchors that must each match
// one statement, and the command line form.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  LOOP_BASE,
  LOOP_HEAD,
  STEPS_BASE,
  STEPS_BLOCK,
  STEPS_BODY,
  STEPS_HEAD,
  SUM_TS,
  extractModule,
} from "./test-inventory-block-fixture.ts";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const CLI = fileURLToPath(new URL("./test-inventory.ts", import.meta.url));

test("a whole function moved by symbol gives the same result as before", (t) => {
  const f = fixture(t, { "cli.mjs": STEPS_BASE });
  f.write({
    "cli.mjs": 'import { executeRun } from "./run.mjs";\n',
    "run.mjs": STEPS_BASE,
  });
  const { exitCode, output } = prove(f, [
    pair("cli.mjs", "run.mjs", { symbols: ["executeRun"] }),
  ]);
  passes(output, exitCode);
  assert.match(output, /\[added import\] \.\/run\.mjs/);
  assert.match(output, /move proof: 1 pair, 0 differences, 1 tolerated/);
  assert.doesNotMatch(output, /extraction|call site/);
});

test("a block pair names its function and anchors in the report", (t) => {
  const f = fixture(t, { "cli.mjs": STEPS_BASE });
  f.write({
    "cli.mjs": STEPS_HEAD,
    "extract.mjs": extractModule(STEPS_BODY),
  });
  const { output } = prove(f, [
    pair("cli.mjs", "extract.mjs", { blocks: [STEPS_BLOCK] }),
  ]);
  assert.match(
    output,
    /pair 1: cli\.mjs \(block executeRun: const first = prepare\(options\); \.\. const second = finish\(first\);\) -> extract\.mjs/,
  );
  assert.match(output, /remainder of cli\.mjs -> cli\.mjs/);
});

test("a block names a declared function and anchors that each match one statement", (t) => {
  const f = fixture(t, { "cli.mjs": STEPS_BASE });
  f.write({
    "cli.mjs": STEPS_HEAD,
    "extract.mjs": extractModule(STEPS_BODY),
  });
  const run = (block: Partial<typeof STEPS_BLOCK>) => () =>
    prove(f, [
      pair("cli.mjs", "extract.mjs", {
        blocks: [{ ...STEPS_BLOCK, ...block }],
      }),
    ]);
  assert.throws(
    run({ symbol: "nope" }),
    /block function nope is not declared at top level in cli\.mjs/,
  );
  assert.throws(
    run({ first: "const missing = 1;" }),
    /block start `const missing = 1;` matches no statement in the body of executeRun in cli\.mjs/,
  );
  assert.throws(
    run({ last: "const label = options.label;" }),
    /block end `const label = options\.label;` matches no statement after the block start in executeRun/,
  );
  assert.throws(
    run({ first: "const" }),
    /block start `const` matches 3 statements in the body of executeRun in cli\.mjs; lengthen it/,
  );
});

test("the command line takes a block as <function>: <first> .. <last>", (t) => {
  const f = fixture(t, { "cli.mjs": LOOP_BASE });
  f.write({ "cli.mjs": LOOP_HEAD, "sum.ts": SUM_TS });
  const run = (block: string, rename: string[] = []) =>
    spawnSync(
      process.execPath,
      [
        CLI,
        "--base",
        "HEAD",
        "--pair",
        "cli.mjs=sum.ts",
        "--block",
        block,
        ...rename,
        "--strip-types",
      ],
      { cwd: f.root, encoding: "utf8" },
    );
  const ok = run(
    "executeRun: let total = 0; .. for (const n of options.values)",
    ["--rename", "options.values=values"],
  );
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(lastLine(ok.stdout), "RESULT: PASS (1 advisory)");
  const unrenamed = run(
    "executeRun: let total = 0; .. for (const n of options.values)",
  );
  assert.equal(unrenamed.status, 1, unrenamed.stdout);
  assert.match(lastLine(unrenamed.stdout)!, /^RESULT: FAIL \(exit 1\)/);
  const noBlock = spawnSync(
    process.execPath,
    [CLI, "--base", "HEAD", "--pair", "cli.mjs=sum.ts", "--rename", "a=b"],
    { cwd: f.root, encoding: "utf8" },
  );
  assert.equal(noBlock.status, 2);
  assert.match(noBlock.stderr, /--rename needs a --block on the same --pair/);
  const noEquals = run("executeRun: let total = 0;", ["--rename", "options"]);
  assert.equal(noEquals.status, 2);
  assert.match(noEquals.stderr, /--rename takes <from>=<to>/);
  const bad = run("executeRun");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--block takes <function>: <first statement>/);
  const orphan = spawnSync(
    process.execPath,
    [CLI, "--base", "HEAD", "--block", "executeRun: x"],
    { cwd: f.root, encoding: "utf8" },
  );
  assert.equal(orphan.status, 2);
  assert.match(orphan.stderr, /--block must follow a --pair/);
  const orphanRename = spawnSync(
    process.execPath,
    [CLI, "--base", "HEAD", "--rename", "a=b"],
    { cwd: f.root, encoding: "utf8" },
  );
  assert.equal(orphanRename.status, 2);
  assert.match(orphanRename.stderr, /--rename must follow a --pair/);
});

test("a block end that matches several statements after the start is ambiguous", (t) => {
  const f = fixture(t, { "cli.mjs": STEPS_BASE });
  f.write({
    "cli.mjs": STEPS_HEAD,
    "extract.mjs": extractModule(STEPS_BODY),
  });
  assert.throws(
    () =>
      prove(f, [
        pair("cli.mjs", "extract.mjs", {
          blocks: [{ ...STEPS_BLOCK, last: "const" }],
        }),
      ]),
    /block end `const` matches 2 statements after the block start in executeRun; lengthen it/,
  );
});

test("a block cannot share a pair or a base file's function with --symbol", (t) => {
  const f = fixture(t, { "cli.mjs": STEPS_BASE });
  f.write({
    "cli.mjs": STEPS_HEAD,
    "extract.mjs": extractModule(STEPS_BODY),
  });
  const block = { blocks: [STEPS_BLOCK] };
  assert.throws(
    () =>
      prove(f, [
        pair("cli.mjs", "extract.mjs", { ...block, symbols: ["executeRun"] }),
      ]),
    /block in executeRun: the whole function is also selected by --symbol/,
  );
  assert.throws(
    () =>
      prove(f, [
        pair("cli.mjs", "extract.mjs", block),
        pair("cli.mjs", "extract.mjs", { symbols: ["executeRun"] }),
      ]),
    /block in executeRun: the whole function is also selected by --symbol/,
  );
  assert.throws(
    () =>
      prove(f, [
        pair("cli.mjs", "extract.mjs", {
          ...block,
          symbols: ["other"],
        }),
      ]),
    /--block cannot share a --pair with --symbol or --test/,
  );
});
