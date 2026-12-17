// The test files of a review's diff, listed through an injected git so no repository is needed.
import assert from "node:assert/strict";
import test from "node:test";
import {
  diffTestFiles,
  movedTestFiles,
  type GitRunner,
} from "./review-diff-tests.ts";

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

// A git whose `diff -M --name-status` lists the renames, and whose per-pair diff gives the changed lines.
const movesGit =
  (status: string, patches: Record<string, string> = {}): GitRunner =>
  (_cwd, ...args) =>
    args.includes("--name-status")
      ? status
      : (patches[args.at(-1) ?? ""] ?? "");
const R = (score: string, from: string, to: string) =>
  `R${score}\0${from}\0${to}\0`;

test("a test file renamed with no change is a move", () => {
  const git = movesGit(
    R("100", "t/a.test.ts", "t/sub/a.test.ts") +
      R("100", "src/x.ts", "src/y.ts") +
      "A\0t/new.test.ts\0M\0t/m.test.ts\0",
  );
  assert.deepEqual(movedTestFiles(git, "/repo", "b", "h"), ["t/sub/a.test.ts"]);
});

test("a renamed test file is a move while its changed lines hold no assertion, and not once one does", () => {
  const git = movesGit(
    R("90", "a.test.ts", "n/a.test.ts") + R("80", "b.test.ts", "n/b.test.ts"),
    {
      "n/a.test.ts": "-import { x } from './x'\n+import { x } from '../x'\n",
      "n/b.test.ts": "-  assert.equal(a, 1)\n+  assert.equal(a, 2)\n",
    },
  );
  assert.deepEqual(movedTestFiles(git, "/repo", "b", "h"), ["n/a.test.ts"]);
});

test("a git that fails leaves no file a move", () => {
  const git = () => {
    throw new Error("bad revision");
  };
  assert.deepEqual(movedTestFiles(git, "/repo", "b", "h"), []);
});
