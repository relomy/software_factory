import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const cli = new URL("./cli.mjs", import.meta.url).pathname;
const run = (...args) =>
  spawnSync(
    process.execPath,
    [cli, "run", "--task", "/nonexistent.json", ...args],
    { encoding: "utf8" }
  );

test("--implement-from-main requires an issue report target or an explicit --no-writers", () => {
  const result = run("--implement-from-main", "--repo", ".");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--issue <number>.*--no-writers/);
});

test("--issue and --no-writers are rejected outside --implement-from-main", () => {
  assert.match(run("--issue", "3").stderr, /only to --implement-from-main/);
  assert.match(run("--no-writers").stderr, /only to --implement-from-main/);
});
