import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

const cli = join(import.meta.dirname, "ratchet-cli.ts");

function run(...args: string[]) {
  return spawnSync("node", [cli, ...args], { encoding: "utf8" });
}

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
