import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  allowance,
  fixture,
  lines,
  ok,
  withoutBaseVariables,
} from "./test-support/ratchet-rule-fixture.ts";

const cli = join(import.meta.dirname, "ratchet-cli.ts");

function run(...args: string[]) {
  return spawnSync("node", [cli, ...args], {
    encoding: "utf8",
    env: withoutBaseVariables(),
  });
}

test("a missing file argument exits 2 before oxlint runs and leaves the allowance unchanged", (t) => {
  const { cwd, run: runIn } = fixture(t);
  const path = join(cwd, allowance);
  const before = readFileSync(path, "utf8");
  // Check is the default mode: it takes no flag.
  for (const flags of [[], ["--shrink"]]) {
    const result = runIn(...flags, "no/such/file.ts");
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /no such file: "no\/such\/file\.ts"/);
    assert.doesNotMatch(result.stderr, /SyntaxError|oxlint/);
  }
  assert.equal(readFileSync(path, "utf8"), before);
});

test("a missing path with a space says several paths may have been passed as one argument", (t) => {
  const { run: runIn } = fixture(t);
  const result = runIn("--shrink", "a.ts b.ts");
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /no such file: "a\.ts b\.ts"/);
  assert.match(
    result.stderr,
    /several paths may have been passed as one argument/,
  );
  assert.match(result.stderr, /zsh does not split \$VAR/);
});

test("a missing path without a space gets no zsh hint", (t) => {
  const { run: runIn } = fixture(t);
  const result = runIn("--shrink", "no/such/file.ts");
  assert.equal(result.status, 2, result.stderr);
  assert.doesNotMatch(result.stderr, /zsh/);
});

test("an existing path that contains a space still works", (t) => {
  const { git, write, run: runIn } = fixture(t);
  write("with space.ts", lines(1));
  git("add", "with space.ts");
  git("commit", "-qm", "add a file with a space in its name");
  const result = runIn("with space.ts");
  ok(result);
  assert.doesNotMatch(result.stderr, /no such file/);
});

test("an unknown flag is a usage error", () => {
  const result = run("--bogus");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /invalid mode flag/);
});

test("combined mode flags are a usage error", () => {
  assert.equal(run("--shrink", "--report").status, 2);
});

test("transfer needs exactly two paths", () => {
  const result = run("--transfer", "only-one.mjs");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage: --transfer <from> <to>/);
});

test("report and init reject file paths", () => {
  for (const mode of ["--report", "--init"]) {
    const result = run(mode, "a.mjs");
    assert.equal(result.status, 2);
    assert.match(result.stderr, /does not take file paths/);
  }
});

test("a refused transfer exits 1 and prints the reason", () => {
  const result = run("--transfer", "no/such/source.mjs", "also/missing.mjs");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no\/such\/source\.mjs has no allowance entry/);
});
