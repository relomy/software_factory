// --block inside a finally clause (`runTask > finally: <first> .. <last>`): the
// run of statements is selected from the body of the function's one `finally`,
// and the rest of the `try` statement (its `try` body and `catch` clause) is
// the frame the source function is compared with.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nested } from "./test-inventory-block-nested-fixture.ts";
import { parseBlockSpec } from "./test-inventory-block.ts";
import {
  fixture,
  lastLine,
  pair,
  passes,
} from "./test-inventory-move-fixture.ts";

const CLI = fileURLToPath(new URL("./test-inventory.ts", import.meta.url));

const START = `    log("starting", label);\n`;
const RUN = `    return await execute(options);\n`;
const CLOSE = `    log("closing", label);
    try {
      await close(label);
    } catch (error) {
      log("close failed", error);
    }
`;
const OPEN = `export async function runTask(options, log) {
  const label = options.label;
  try {
`;
const frame = (start: string, finish: string, catchClause = "") =>
  `${OPEN}${start}${RUN}  }${catchClause} finally {\n${finish}  }\n}\n`;
const IMPORT = `import { cleanUp } from "./cleanup.ts";\n\n`;

const BASE = frame(START, CLOSE);
const CALL = `    await cleanUp(log, label);\n`;
const HEAD = IMPORT + frame(START, CALL);
const MODULE = `export async function cleanUp(log: Log, label: string) {
${CLOSE.replace(/^ {2}/gm, "")}}
`;
const BLOCK = {
  symbol: "runTask",
  within: "finally" as const,
  first: 'log("closing"',
  last: "try",
};
const proof = (
  t: test.TestContext,
  head: Record<string, string>,
  options: { base?: string; stripTypes?: boolean; blocks?: object[] } = {},
) =>
  nested(
    t,
    head,
    [
      pair("cli.mjs", "cleanup.ts", {
        blocks: (options.blocks ?? [BLOCK]) as never,
      }),
    ],
    { base: options.base ?? BASE, stripTypes: options.stripTypes ?? true },
  );

for (const stripTypes of [true, false]) {
  test(`statements moved out of a finally into a typed function pass, strip-types ${stripTypes}`, (t) => {
    const { exitCode, output } = proof(
      t,
      { "cli.mjs": HEAD, "cleanup.ts": MODULE },
      { stripTypes },
    );
    passes(output, exitCode);
    assert.match(output, /block runTask > finally: log\("closing" \.\. try/);
    assert.match(output, /\[added call site\]/);
  });
}

const failing: [string, Record<string, string>, RegExp][] = [
  [
    "a changed statement in the moved block",
    {
      "cli.mjs": HEAD,
      "cleanup.ts": MODULE.replace("log(", "warn("),
    },
    /\+ cleanup\.ts:\d+: +warn\("closing"/,
  ],
  [
    "a changed try body",
    {
      "cli.mjs": HEAD.replace(START, `    log("begin", label);\n`),
      "cleanup.ts": MODULE,
    },
    /- cli\.mjs:\d+: +log\("starting"/,
  ],
  [
    "a statement left in the finally beside the call",
    {
      "cli.mjs": HEAD.replace(CALL, CALL + `    log("extra", label);\n`),
      "cleanup.ts": MODULE,
    },
    /\+ cli\.mjs:\d+: +log\("extra"/,
  ],
  [
    "a finally without the call",
    {
      "cli.mjs": HEAD.replace(CALL, `    log("closing", label);\n`),
      "cleanup.ts": MODULE,
    },
    /block without call site/,
  ],
];

for (const [title, files, named] of failing) {
  test(`${title} fails`, (t) => {
    const { exitCode, output } = proof(t, files);
    assert.equal(exitCode, 1, output);
    assert.match(lastLine(output) ?? "", /^RESULT: FAIL/);
    assert.match(output, named);
  });
}

test("a head whose try lost its finally fails", (t) => {
  const { exitCode, output } = proof(t, {
    "cli.mjs":
      IMPORT +
      `${OPEN}${START}${RUN}  } catch (error) {\n    throw error;\n  }\n}\n`,
    "cleanup.ts": MODULE,
  });
  assert.equal(exitCode, 1, output);
  assert.match(lastLine(output) ?? "", /^RESULT: FAIL/);
});

test("a function whose try has no finally cannot be selected into", (t) => {
  const plain = `${OPEN}${START}${RUN}  } catch (error) {\n    throw error;\n  }\n}\n`;
  assert.throws(
    () => proof(t, { "cli.mjs": plain, "cleanup.ts": MODULE }, { base: plain }),
    /block path `runTask > finally`: the body of runTask in cli\.mjs has no finally clause/,
  );
});

test("a finally block is selected from a try with a catch clause too", (t) => {
  const withCatch = frame(
    START,
    CLOSE,
    " catch (error) {\n    throw error;\n  }",
  );
  const head =
    IMPORT + frame(START, CALL, " catch (error) {\n    throw error;\n  }");
  const { exitCode, output } = proof(
    t,
    { "cli.mjs": head, "cleanup.ts": MODULE },
    { base: withCatch },
  );
  passes(output, exitCode);
});

test("a nested try inside the finally is not taken for the finally", (t) => {
  // The try body holds its own finally; only the clause of the outer try counts.
  const inner = `${OPEN}    try {\n      await a();\n    } finally {\n      b();\n    }\n${RUN}  } finally {\n${CLOSE}  }\n}\n`;
  const head = `${IMPORT}${OPEN}    try {\n      await a();\n    } finally {\n      b();\n    }\n${RUN}  } finally {\n${CALL}  }\n}\n`;
  const { exitCode, output } = proof(
    t,
    { "cli.mjs": head, "cleanup.ts": MODULE },
    { base: inner },
  );
  passes(output, exitCode);
});

test("blocks of the try and of the finally of one function pass together", (t) => {
  const announce = `export function announce(log: Log, label: string) {
  log("starting", label);
}
`;
  const head =
    `import { announce } from "./announce.ts";\n` +
    IMPORT +
    frame(`    announce(log, label);\n`, CALL);
  const f = fixture(t, { "cli.mjs": BASE });
  f.write({ "cli.mjs": head, "cleanup.ts": MODULE, "announce.ts": announce });
  const run = spawnSync(
    process.execPath,
    [
      CLI,
      ...["--base", "HEAD", "--strip-types"],
      ...["--pair", "cli.mjs=cleanup.ts"],
      ...["--block", 'runTask > finally: log("closing" .. try'],
      ...["--pair", "cli.mjs=announce.ts"],
      ...["--block", 'runTask > try: log("starting"'],
    ],
    { cwd: f.root, encoding: "utf8" },
  );
  passes(run.stdout, run.status ?? -1);
});

test("two blocks of one finally may not overlap", (t) => {
  assert.throws(
    () =>
      proof(
        t,
        { "cli.mjs": HEAD, "cleanup.ts": MODULE },
        {
          blocks: [BLOCK, { ...BLOCK, first: "try", last: "try" }],
        },
      ),
    /overlapping --block selections in runTask in cli\.mjs/,
  );
});

test("the command line takes a finally block as <function> > finally: <first> .. <last>", (t) => {
  const f = fixture(t, { "cli.mjs": BASE });
  f.write({ "cli.mjs": HEAD, "cleanup.ts": MODULE });
  const run = (block: string) =>
    spawnSync(
      process.execPath,
      [
        CLI,
        "--base",
        "HEAD",
        "--pair",
        "cli.mjs=cleanup.ts",
        "--block",
        block,
        "--strip-types",
      ],
      { cwd: f.root, encoding: "utf8" },
    );
  const ok = run('runTask > finally: log("closing" .. try');
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(lastLine(ok.stdout), "RESULT: PASS");
  const nowhere = run("runTask > catch: try");
  assert.equal(nowhere.status, 2);
  assert.match(
    nowhere.stderr,
    /--block path `runTask > catch` is not a statement list; the paths are `runTask > try`, `runTask > finally`, `runTask > try > try`, `runTask > try > catch` and `runTask > try > finally`/,
  );
  const deeper = run("runTask > finally > try: try");
  assert.equal(deeper.status, 2);
  assert.match(
    deeper.stderr,
    /--block path `runTask > finally > try` is not a statement list/,
  );
});

test("a finally path parses into the block spec", () => {
  assert.deepEqual(parseBlockSpec("runTask > finally: a .. b"), {
    symbol: "runTask",
    within: "finally",
    first: "a",
    last: "b",
  });
});
