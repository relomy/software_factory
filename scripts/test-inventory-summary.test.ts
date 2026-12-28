// `--summary`: a move proof that leaves the source lines of tolerated findings
// out of each block and keeps everything else, with the default unchanged.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const BASE = "function f() {\n  return g();\n}\n";
const HEAD =
  'import { h } from "./h.ts";\n\nexport function f() {\n  return g();\n}\n';

test("--summary keeps the tolerated counts and drops their source lines", (t) => {
  const f = fixture(t, { "a.mjs": BASE });
  f.write({ "b.ts": HEAD });
  const full = prove(f, [pair("a.mjs", "b.ts")]);
  const summary = prove(f, [pair("a.mjs", "b.ts")], [], { summary: true });
  passes(full.output, full.exitCode);
  passes(summary.output, summary.exitCode);
  assert.match(full.output, /\[added import\]/);
  assert.match(full.output, /\+ b\.ts:1: import \{ h \} from "\.\/h\.ts";/);
  assert.equal(
    summary.output,
    [
      "inventory: no test files in scope; skipped",
      "pair 1: a.mjs -> b.ts",
      "  tolerated: 1 added export, 1 added import",
      "move proof: 1 pair, 0 differences, 2 tolerated",
      "RESULT: PASS",
      "",
    ].join("\n"),
  );
});

test("an absent or false summary prints the full proof", (t) => {
  const f = fixture(t, { "a.mjs": BASE });
  f.write({ "b.ts": HEAD });
  const omitted = prove(f, [pair("a.mjs", "b.ts")]);
  const off = prove(f, [pair("a.mjs", "b.ts")], [], { summary: false });
  assert.equal(off.output, omitted.output);
  assert.equal(off.exitCode, omitted.exitCode);
});

test("--summary still lists every difference with its source lines", (t) => {
  const f = fixture(t, { "a.mjs": "before();\nafter();\n" });
  f.write({ "b.mjs": "after();\nbefore();\n" });
  const full = prove(f, [pair("a.mjs", "b.mjs")]);
  const summary = prove(f, [pair("a.mjs", "b.mjs")], [], { summary: true });
  assert.equal(full.exitCode, 1, full.output);
  assert.equal(summary.output, full.output);
  assert.equal(summary.exitCode, 1);
  assert.match(summary.output, /\[moved\]/);
  assert.match(summary.output, /- a\.mjs:\d: (before|after)\(\);/);
});

test("--summary still lists advisories with their source lines", (t) => {
  const f = fixture(t, { "a.mjs": "const run = (value) => f(value);\n" });
  f.write({
    "a.mjs": "",
    "a.ts": "export const run = (value: string) => f(value) + 1;\n",
  });
  const strip = { stripTypes: true };
  const full = prove(f, [pair("a.mjs", "a.ts")], [], strip);
  const summary = prove(f, [pair("a.mjs", "a.ts")], [], {
    ...strip,
    summary: true,
  });
  assert.match(full.output, /advisory, not a gate/);
  assert.equal(lastLine(summary.output), lastLine(full.output));
  assert.match(summary.output, /advisory, not a gate/);
  assert.match(summary.output, /\+ a\.ts:\d+: .*f\(value\) \+ 1/);
  assert.doesNotMatch(summary.output, /\[added export\]/);
  assert.match(full.output, /\[added export\]/);
});

test("--summary applies to a --pure-move proof", (t) => {
  const f = fixture(t, {
    "a.mjs": "export const run = 1;\n",
    "a.test.mjs": 'import test from "node:test";\ntest("x", () => {});\n',
  });
  f.write({
    "a.mjs": "",
    "a.ts": 'import { h } from "./h.ts";\nexport const run = 1;\n',
  });
  const scope = ["a.mjs", "a.ts", "a.test.mjs"];
  const full = prove(f, [], scope, { pureMove: true });
  const summary = prove(f, [], scope, { pureMove: true, summary: true });
  assert.equal(full.exitCode, 0, full.output);
  assert.match(full.output, /\[added import\]/);
  assert.doesNotMatch(summary.output, /\[added import\]/);
  assert.match(summary.output, /tolerated: .*1 added import/);
  assert.equal(lastLine(summary.output), lastLine(full.output));
});

test("the command line takes --summary and documents it in the usage", (t) => {
  const f = fixture(t, { "a.mjs": BASE });
  f.write({ "b.ts": HEAD });
  const cli = fileURLToPath(new URL("./test-inventory.ts", import.meta.url));
  const run = (...flags: string[]) =>
    spawnSync(
      process.execPath,
      [cli, "--base", "HEAD", "--pair", "a.mjs=b.ts", ...flags],
      { cwd: f.root, encoding: "utf8" },
    );
  const full = run();
  const summary = run("--summary");
  assert.equal(full.status, 0, full.stdout + full.stderr);
  assert.equal(summary.status, 0, summary.stdout + summary.stderr);
  assert.match(full.stdout, /\[added import\]/);
  assert.doesNotMatch(summary.stdout, /\[added import\]/);
  assert.match(summary.stdout, /tolerated: 1 added export, 1 added import/);
  const help = spawnSync(process.execPath, [cli, "--help"], {
    encoding: "utf8",
  });
  assert.match(help.stdout, /--summary {5}omit the source lines of tolerated/);
  assert.match(help.stdout, /every advisory, every difference and the RESULT/);
  assert.match(help.stdout, /a PR body may use the --summary output/);
});
