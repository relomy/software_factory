// The test files of a review's diff, listed through an injected git so no repository is needed.
import assert from "node:assert/strict";
import test from "node:test";
import { diffTestFiles } from "./review-diff-tests.ts";

test("lists the test files of base...head and leaves the rest out", () => {
  const calls: string[][] = [];
  const git = (cwd: string, ...args: string[]) => {
    calls.push([cwd, ...args]);
    return "src/a.ts\0src/a.test.ts\0docs/x.md\0tests/b.ts\0";
  };
  assert.deepEqual(diffTestFiles(git, "/repo", "base", "head"), [
    "src/a.test.ts",
    "tests/b.ts",
  ]);
  assert.deepEqual(calls, [
    ["/repo", "diff", "--name-only", "--no-renames", "-z", "base...head"],
  ]);
});

test("a diff with no test files lists none", () => {
  assert.deepEqual(
    diffTestFiles(() => "src/a.ts\0", "/repo", "b", "h"),
    [],
  );
});

test("a git that fails leaves the list unknown, not empty", () => {
  const git = () => {
    throw new Error("bad revision");
  };
  assert.equal(diffTestFiles(git, "/repo", "b", "h"), undefined);
});
