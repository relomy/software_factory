// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const run = (...args: string[]) =>
  spawnSync(
    process.execPath,
    [
      cli,
      "run",
      ...(args.includes("--issue") ? [] : ["--task", "/nonexistent.json"]),
      ...args,
    ],
    { encoding: "utf8" },
  );

test("--implement-from-main requires an issue report target or an explicit --no-writers", () => {
  const result = run("--implement-from-main", "--repo", ".");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--issue <number>.*--no-writers/);
});

test("issue run rejects task-file source and branch override", () => {
  assert.match(
    run("--issue", "3", "--task", "/tmp/task.json").stderr,
    /cannot be combined/,
  );
  assert.match(
    run("--issue", "3", "--no-writers", "--repo", ".", "--branch", "x").stderr,
    /--branch is not supported/,
  );
});
