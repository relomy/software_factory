// `--preflight`: the planned selections checked against the base ref alone, with
// no head file: each resolves, fits its flag, and has a line count.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fixture, lastLine, pair } from "./test-inventory-move-fixture.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";
import { runPreflight } from "./test-inventory-preflight.ts";

const BASE = `import { wrapped } from "./wrapped.mjs";

export class Runner {
  wrapped(a) {
    return wrapped(this, a);
  }

  full(a) {
    const n = this.n;
    return a + n;
  }

  async other(a) {
    return await this.full(a);
  }

  open(a) {
    const first = a;
    const second = first + 1;
    const third = second + 1;
    return third;
  }
}

export function top(a) {
  return a;
}
`;

const FILES = { "cli.mjs": BASE, "wrapped.mjs": "export const wrapped = 1;\n" };

function preflight(t: test.TestContext, ...pairs: PairSpec[]) {
  const f = fixture(t, FILES);
  // No head file exists: the preflight reads the base only.
  return runPreflight({
    cwd: f.root,
    baseRef: "HEAD",
    stripTypes: false,
    pairs,
  });
}

const planned = (rest: Partial<PairSpec>) =>
  pair("cli.mjs", "head.mjs", { renames: [], ...rest });

test("valid selections pass with the line total", (t) => {
  const { exitCode, output } = preflight(
    t,
    planned({
      symbols: ["Runner.other", "Runner.full", "top"],
      dropMethods: ["Runner.full"],
      dropWrappers: ["Runner.wrapped"],
    }),
  );
  assert.equal(exitCode, 0, output);
  assert.match(
    output,
    /ok {6}--symbol Runner\.other: method, full body, 3 lines/,
  );
  assert.match(output, /ok {6}--symbol top: top-level declaration, 3 lines/);
  assert.match(output, /ok {6}--drop-method Runner\.full: full body, 4 lines/);
  assert.match(
    output,
    /ok {6}--drop-wrapper Runner\.wrapped: wrapper, 3 lines/,
  );
  assert.match(output, /selected: 13 lines in 4 selections, 0 invalid/);
  assert.equal(
    lastLine(output),
    "RESULT: PASS (preflight: 4 selections, 13 lines)",
  );
});

test("a block and a test are resolved and counted", (t) => {
  const { exitCode, output } = preflight(
    t,
    planned({
      blocks: [
        {
          symbol: "Runner.open",
          first: "const first",
          last: "const third",
        },
      ],
    }),
  );
  assert.equal(exitCode, 0, output);
  assert.match(
    output,
    /ok {6}--block "Runner\.open: const first \.\. const third": block, 3 lines/,
  );
});

test("each invalid combination is rejected with a message naming the selection", (t) => {
  const cases: [Partial<PairSpec>, RegExp][] = [
    [
      { symbols: ["top"], dropWrappers: ["Runner.full"] },
      /INVALID --drop-wrapper Runner\.full: not a wrapper at base/,
    ],
    [
      { symbols: ["Runner.wrapped"], dropMethods: ["Runner.wrapped"] },
      /INVALID --drop-method Runner\.wrapped: a wrapper has no body to move: use --drop-wrapper/,
    ],
    [
      { symbols: ["Runner.full", "Runner.full"], dropMethods: ["Runner.full"] },
      /INVALID --drop-method Runner\.full: the method is also selected by --symbol/,
    ],
    [
      { symbols: ["Runner.wrapped"], dropWrappers: ["Runner.wrapped"] },
      /INVALID --drop-wrapper Runner\.wrapped: the method is also selected by --symbol/,
    ],
    [
      {
        symbols: ["Runner.full"],
        dropMethods: ["Runner.full"],
        dropWrappers: ["Runner.full"],
      },
      /INVALID --drop-wrapper Runner\.full: .*also named by --drop-method/,
    ],
    [
      { dropWrappers: ["Runner.wrapped"] },
      /INVALID --drop-wrapper Runner\.wrapped: needs a --symbol, --test or --block on a --pair of cli\.mjs/,
    ],
    [
      { symbols: ["Runner.nope"] },
      /INVALID --symbol Runner\.nope: method Runner\.nope is not a member of class Runner/,
    ],
    [
      { symbols: ["missing"] },
      /INVALID --symbol missing: symbol missing is not declared at top level in cli\.mjs/,
    ],
    [
      { tests: ["no such test"] },
      /INVALID --test "no such test": test "no such test" is not a top-level test/,
    ],
    [
      { symbols: ["top"], dropMethods: ["Runner.nope"] },
      /INVALID --drop-method Runner\.nope: method Runner\.nope is not a member/,
    ],
    [
      { symbols: ["top"], dropWrappers: ["Nope.method"] },
      /INVALID --drop-wrapper Nope\.method: class Nope is not declared at top level/,
    ],
    [
      {
        symbols: ["top"],
        blocks: [
          { symbol: "Runner.open", first: "const first", last: "return" },
        ],
      },
      /INVALID --block "Runner\.open: const first \.\. return": a --block cannot share a --pair with --symbol or --test/,
    ],
    [
      {
        blocks: [{ symbol: "Runner.open", first: "nothing", last: "nothing" }],
      },
      /INVALID --block "Runner\.open: nothing": .*nothing/,
    ],
  ];
  for (const [rest, message] of cases) {
    const { exitCode, output } = preflight(t, planned(rest));
    assert.equal(exitCode, 1, output);
    assert.match(output, message);
    assert.match(
      lastLine(output) ?? "",
      /^RESULT: FAIL \(exit 1\): \d+ invalid$/,
    );
  }
});

test("a block of a function that another pair moves whole is invalid, naming the block", (t) => {
  const { exitCode, output } = preflight(
    t,
    planned({
      blocks: [
        { symbol: "Runner.open", first: "const first", last: "const third" },
      ],
    }),
    planned({ symbols: ["Runner.open"] }),
  );
  assert.equal(exitCode, 1, output);
  assert.match(
    output,
    /INVALID --block "Runner\.open: const first \.\. const third": block in Runner\.open: the whole method is also selected by --symbol/,
  );
});

test("one invalid selection does not hide the valid ones", (t) => {
  const { exitCode, output } = preflight(
    t,
    planned({ symbols: ["top", "Runner.nope", "Runner.full"] }),
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /ok {6}--symbol top:/);
  assert.match(output, /ok {6}--symbol Runner\.full:/);
  assert.match(output, /selected: 7 lines in 3 selections, 1 invalid/);
  assert.equal(lastLine(output), "RESULT: FAIL (exit 1): 1 invalid");
});

test("a base file that is not at the base ref is invalid", (t) => {
  const { exitCode, output } = preflight(
    t,
    pair("gone.mjs", "head.mjs", { symbols: ["top"] }),
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /INVALID gone\.mjs is not in HEAD/);
});

test("the command line takes --preflight and --drop-method and documents both", (t) => {
  const f = fixture(t, FILES);
  const cli = fileURLToPath(new URL("./test-inventory.ts", import.meta.url));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, "--base", "HEAD", ...args], {
      cwd: f.root,
      encoding: "utf8",
    });
  const ok = run(
    "--preflight",
    "--pair",
    "cli.mjs=head.mjs",
    "--symbol",
    "Runner.other",
    "--drop-method",
    "Runner.full",
  );
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /--drop-method Runner\.full: full body, 4 lines/);
  const bad = run(
    "--preflight",
    "--pair",
    "cli.mjs=head.mjs",
    "--symbol",
    "Runner.other",
    "--drop-wrapper",
    "Runner.full",
  );
  assert.equal(bad.status, 1, bad.stdout);
  assert.match(bad.stdout, /INVALID --drop-wrapper Runner\.full/);
  const shape = run(
    "--preflight",
    "--pair",
    "cli.mjs=head.mjs",
    "--drop-method",
    "full",
  );
  assert.equal(shape.status, 2, shape.stdout + shape.stderr);
  assert.match(shape.stderr, /--drop-method full: takes <Class>\.<method>/);
  const none = run("--preflight");
  assert.equal(none.status, 2, none.stdout + none.stderr);
  assert.match(none.stderr, /--preflight needs at least one --pair/);
  const help = run("--help");
  assert.match(help.stdout, /--preflight/);
  assert.match(help.stdout, /--drop-method <Class>\.<method>/);
});
