// The optional type-strip pre-step of the move proof: a typed `.ts` head is
// stripped of its types, then compared in order with the untyped base. Strip
// errors are reported apart from a clean diff, runtime differences are advisory,
// and `!` and `satisfies` are flagged because they erase silently.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove as proveWith,
} from "./test-inventory-move-fixture.ts";
import type { Fixture } from "./test-inventory-fixture.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";

const prove = (f: Fixture, pairs: PairSpec[]) =>
  proveWith(f, pairs, [], { stripTypes: true });

const UNTYPED = `function parse(args) {
  const setters = new Map([["a", (value) => value]]);
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    options.issue = Number(arg);
  }
  if (options.issue < 1) return setters.get(String(args));
  return f();
}
`;

const TYPED = `export function parse(args: string[]): unknown {
  const setters = new Map<string, (value: string) => unknown>([["a", (value: string) => value]]);
  const options: { issue?: number } = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    options.issue = Number(arg);
  }
  if (options.issue! < 1) return setters.get(String(args));
  return f<string>();
}
`;

test("a typed copy with a generic argument, ! and as is proven equal to the untyped original", (t) => {
  const f = fixture(t, { "a.mjs": UNTYPED });
  f.write({ "a.mjs": "", "a.ts": TYPED });
  const { exitCode, output } = prove(f, [pair("a.mjs", "a.ts")]);
  passes(output, exitCode);
  assert.match(
    output,
    /move proof: 1 pair, 0 differences, 1 tolerated, 1 advisory/
  );
  assert.match(
    output,
    /\[erased non-null assertion\] a\.ts:8: .*options\.issue!/
  );
  assert.doesNotMatch(output, /\[runtime difference/);
});

test("f<string>() and the stripper's whitespace residue are not differences", (t) => {
  const f = fixture(t, {
    "a.mjs": "const run = (value) => f();\nconst m = new Map();\nlet a = b;\n",
  });
  f.write({
    "a.mjs": "",
    "a.ts":
      "const run = (value: string) => f<string>();\nconst m = new Map<string, number>();\nlet a = b as string;\n",
  });
  const { exitCode, output } = prove(f, [pair("a.mjs", "a.ts")]);
  passes(output, exitCode);
  assert.match(output, /0 differences/);
});

test("without --strip-types a typed head still fails the proof", (t) => {
  const f = fixture(t, { "a.mjs": "const run = (value) => f();\n" });
  f.write({ "a.mjs": "", "a.ts": "const run = (value: string) => f();\n" });
  const { exitCode, output } = proveWith(f, [pair("a.mjs", "a.ts")]);
  assert.equal(exitCode, 1, output);
  assert.doesNotMatch(output, /advisory/);
});

const UNSUPPORTED: [string, string][] = [
  ["an enum", "export enum Mode {\n  A,\n}\n"],
  [
    "a parameter property",
    "export class Box {\n  constructor(private readonly size: number) {}\n}\n",
  ],
];

for (const [name, source] of UNSUPPORTED) {
  test(`${name} is a strip error, not an empty diff`, (t) => {
    const f = fixture(t, { "a.mjs": "const unrelated = 1;\n" });
    f.write({ "a.mjs": "", "a.ts": source });
    const { exitCode, output } = prove(f, [pair("a.mjs", "a.ts")]);
    assert.equal(exitCode, 1, output);
    assert.match(output, /type strip error: a\.ts: .*not supported/);
    assert.match(output, /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/);
    assert.match(lastLine(output) ?? "", /^RESULT: FAIL.*type strip: 1 error/);
    assert.match(output, /1 type strip error, not compared/);
    assert.doesNotMatch(output, /0 differences/);
  });
}

test("a runtime difference is listed as advisory and does not fail the run", (t) => {
  const f = fixture(t, { "a.mjs": UNTYPED });
  f.write({
    "a.mjs": "",
    "a.ts": TYPED.replace("index += 1", "index += 2"),
  });
  const { exitCode, output } = prove(f, [pair("a.mjs", "a.ts")]);
  passes(output, exitCode);
  assert.match(output, /\[runtime difference: changed\]/);
  assert.match(output, /\+ a\.ts:\d+: .*index \+= 2/);
  assert.match(output, /- a\.mjs:\d+: .*index \+= 1/);
  assert.match(
    output,
    /move proof: 1 pair, 0 differences, \d+ tolerated, \d+ advisory/
  );
});

test("! and satisfies are flagged with their source lines", (t) => {
  const f = fixture(t, {
    "a.mjs":
      "const size = items.length;\nconst config = { a: 1 };\nconst left = value;\n",
  });
  f.write({
    "a.mjs": "",
    "a.ts":
      "const size = items!.length;\nconst config = { a: 1 } satisfies Config;\nconst left = !value;\n",
  });
  const { exitCode, output } = prove(f, [pair("a.mjs", "a.ts")]);
  passes(output, exitCode);
  assert.match(
    output,
    /\[erased non-null assertion\] a\.ts:1: .*items!\.length/
  );
  assert.match(output, /\[erased satisfies\] a\.ts:2: .*satisfies Config/);
  assert.doesNotMatch(output, /erased non-null assertion\] a\.ts:3/);
});

test("a selection of a seam is stripped and compared, and its remainder stays a hard gate", (t) => {
  const base =
    "function keep(args) {\n  return args;\n}\n\nfunction moved(args) {\n  return args.length;\n}\n";
  const f = fixture(t, { "cli.mjs": base });
  f.write({
    "cli.mjs": "function keep(args) {\n  return args;\n}\n",
    "m.ts":
      "export function moved(args: string[]): number {\n  return args.length;\n}\n",
  });
  const pairs = [pair("cli.mjs", "m.ts", { symbols: ["moved"] })];
  const moved = prove(f, pairs);
  passes(moved.output, moved.exitCode);
  f.write({ "cli.mjs": "function keep(args) {\n  return args.length;\n}\n" });
  const broken = prove(f, pairs);
  assert.equal(broken.exitCode, 1, broken.output);
  assert.match(broken.output, /remainder of cli\.mjs/);
});

test("--pure-move with --strip-types compares scoped files after stripping", (t) => {
  const f = fixture(t, {
    "a.mjs": "export const run = (value) => f();\n",
    "a.test.mjs": 'import test from "node:test";\ntest("x", () => {});\n',
  });
  f.write({
    "a.mjs": "",
    "a.ts": "export const run = (value: string) => f<string>();\n",
  });
  const { exitCode, output } = proveWith(
    f,
    [],
    ["a.mjs", "a.ts", "a.test.mjs"],
    {
      stripTypes: true,
      pureMove: true,
    }
  );
  passes(output, exitCode);
});

test("the command line takes --strip-types", (t) => {
  const f = fixture(t, { "a.mjs": "const run = (value) => f();\n" });
  f.write({ "a.mjs": "", "a.ts": "const run = (value: string) => f();\n" });
  const cli = new URL("./test-inventory.ts", import.meta.url).pathname;
  const run = (...flags: string[]) =>
    spawnSync(
      process.execPath,
      [cli, "--base", "HEAD", "--pair", "a.mjs=a.ts", ...flags],
      { cwd: f.root, encoding: "utf8" }
    );
  assert.equal(run().status, 1);
  const stripped = run("--strip-types");
  assert.equal(stripped.status, 0, stripped.stdout + stripped.stderr);
  assert.equal(lastLine(stripped.stdout), "RESULT: PASS");
});

test("--pure-move reports a head that cannot be stripped as a strip error", (t) => {
  const f = fixture(t, {
    "a.mjs": "export const run = 1;\n",
    "a.test.mjs": 'import test from "node:test";\ntest("x", () => {});\n',
  });
  f.write({ "a.mjs": "", "a.ts": "export enum Mode {\n  A,\n}\n" });
  const { exitCode, output } = proveWith(
    f,
    [],
    ["a.mjs", "a.ts", "a.test.mjs"],
    { stripTypes: true, pureMove: true }
  );
  assert.equal(exitCode, 1, output);
  assert.match(output, /type strip error: a\.ts: .*enum/);
  assert.match(lastLine(output) ?? "", /type strip: 1 error/);
});
