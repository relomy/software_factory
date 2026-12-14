// How a nested --block is selected: the path, the anchors that must each match
// one statement of the list, the lists a function lacks, and the command line.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  BASE,
  BLOCK,
  HEAD,
  MODULE,
  factoryPair,
  nested,
} from "./test-inventory-block-nested-fixture.ts";
import { fixture, lastLine, pair } from "./test-inventory-move-fixture.ts";
import { parseBlockSpec } from "./test-inventory-block.ts";

const CLI = fileURLToPath(new URL("./test-inventory.ts", import.meta.url));

test("a path that is not a statement list, or a list the function lacks, is an error that says so", (t) => {
  const run = (block: Partial<typeof BLOCK>) => () =>
    nested(t, { "cli.mjs": HEAD, "recorders.ts": MODULE }, [
      factoryPair({ ...BLOCK, ...block }),
    ]);
  assert.throws(
    run({ symbol: "nope" }),
    /block function nope is not declared at top level in cli\.mjs/,
  );
  assert.throws(
    run({ first: "const missing =" }),
    /block start `const missing =` matches no statement in the try block of runTask in cli\.mjs/,
  );
  assert.throws(
    run({ first: "const" }),
    /block start `const` matches 3 statements in the try block of runTask in cli\.mjs; lengthen it/,
  );
  assert.throws(
    run({ last: "const label =" }),
    /block end `const label =` matches no statement after the block start in runTask > try/,
  );
  assert.throws(
    run({ last: "const" }),
    /block end `const` matches 3 statements after the block start in runTask > try; lengthen it/,
  );
});

test("a function without a try, or with two, cannot be selected into", (t) => {
  const none = "export function plain(options) {\n  const a = 1;\n}\n";
  assert.throws(
    () =>
      nested(
        t,
        { "cli.mjs": none, "recorders.ts": MODULE },
        [factoryPair({ ...BLOCK, symbol: "plain" })],
        { base: none },
      ),
    /block path `plain > try`: the body of plain in cli\.mjs has no try statement/,
  );
  const two = `export function twice(options) {
  try {
    const a = 1;
  } finally {
    stop();
  }
  try {
    const a = 2;
  } finally {
    stop();
  }
}
`;
  assert.throws(
    () =>
      nested(
        t,
        { "cli.mjs": two, "recorders.ts": MODULE },
        [
          factoryPair({
            ...BLOCK,
            symbol: "twice",
            first: "const a = 1;",
            last: "const a = 1;",
          }),
        ],
        { base: two },
      ),
    /block path `twice > try`: the body of twice in cli\.mjs has 2 try statements/,
  );
});

test("a nested selection may not start inside a block that also selects the whole try", (t) => {
  assert.throws(
    () =>
      nested(t, { "cli.mjs": HEAD, "recorders.ts": MODULE }, [
        pair("cli.mjs", "recorders.ts", {
          blocks: [BLOCK, { symbol: "runTask", first: "try {", last: "try {" }],
        }),
      ]),
    /overlapping --block selections in runTask in cli\.mjs/,
  );
});

test("the command line takes a nested block as <function> > try: <first> .. <last>", (t) => {
  const f = fixture(t, { "cli.mjs": BASE });
  f.write({ "cli.mjs": HEAD, "recorders.ts": MODULE });
  const run = (block: string) =>
    spawnSync(
      process.execPath,
      [
        CLI,
        "--base",
        "HEAD",
        "--pair",
        "cli.mjs=recorders.ts",
        "--block",
        block,
        "--strip-types",
      ],
      { cwd: f.root, encoding: "utf8" },
    );
  const ok = run("runTask > try: const recordStart = .. const recordStop =");
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(lastLine(ok.stdout), "RESULT: PASS");
  const nowhere = run("runTask > catch: const recordStart =");
  assert.equal(nowhere.status, 2);
  assert.match(
    nowhere.stderr,
    /--block path `runTask > catch` is not a statement list; the paths are `runTask > try`, `runTask > finally`, `runTask > try > try`, `runTask > try > catch` and `runTask > try > finally`/,
  );
  const deeper = run("runTask > try > try > try: const recordStart =");
  assert.equal(deeper.status, 2);
  assert.match(
    deeper.stderr,
    /--block path `runTask > try > try > try` is not a statement list/,
  );
  const innerCatch = run("runTask > catch > try: const recordStart =");
  assert.equal(innerCatch.status, 2);
  assert.match(
    innerCatch.stderr,
    /--block path `runTask > catch > try` is not a statement list/,
  );
  const noInner = run("runTask > try > try: const recordStart =");
  assert.equal(noInner.status, 2);
  assert.match(
    noInner.stderr,
    /block path `runTask > try > try`: the try block of runTask in cli\.mjs has no try statement/,
  );
  const missing = run("runTask > try: const missing =");
  assert.equal(missing.status, 2);
  assert.match(
    missing.stderr,
    /block start `const missing =` matches no statement in the try block of runTask in cli\.mjs/,
  );
});

test("a path parses into the block spec, and a top-level spec is unchanged", () => {
  assert.deepEqual(parseBlockSpec("runTask > try: a .. b"), {
    symbol: "runTask",
    within: "try",
    first: "a",
    last: "b",
  });
  for (const within of ["try > try", "try > catch", "try > finally"]) {
    assert.deepEqual(parseBlockSpec(`runTask > ${within}: a .. b`), {
      symbol: "runTask",
      within,
      first: "a",
      last: "b",
    });
  }
  assert.deepEqual(parseBlockSpec("runTask: a .. b"), {
    symbol: "runTask",
    first: "a",
    last: "b",
  });
});
