// What `prune` leaves alone inside a run directory: another worktree or repository, a checkout git cannot read as its
// own, and a worktree under a kept folder. Fixture state directories and temporary git repositories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import { addRun, exists, prune, withPruneState } from "./prune-fixture.ts";
import type { PruneState } from "./prune-fixture.ts";

// An unsuccessful run past the cutoff: selected by age, so uncommitted work does not skip it.
const addOldFailedRun = (
  state: PruneState,
  options: { worktree?: boolean; tracked?: Record<string, string> } = {},
) => addRun(state, { task: "old-failed", status: "failed", ...options });

const clock = { now: () => new Date("2027-01-10T12:00:00.000Z") };

async function write(path: string, contents: string) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, contents);
}

/** A repository of its own at `path`, with `file` committed in it. */
async function nestedRepository(path: string, file: string) {
  createScratchRepo(path);
  await write(join(path, file), "tracked\n");
  git(path, "add", "-A", "-f");
  git(path, "commit", "-q", "-m", "nested");
}

test("a worktree inside an ignored dist/ keeps its modified and untracked files", () =>
  withPruneState(async (state) => {
    const run = await addOldFailedRun(state, {
      tracked: { "src/a.txt": "one\n" },
    });
    const inner = join(run.repository, "dist", "inner");
    git(run.repository, "worktree", "add", "-q", "--detach", inner, run.head);
    await write(join(inner, "src/a.txt"), "two\n");
    await write(join(inner, "untracked.txt"), "new\n");
    const result = await prune(state, [], clock);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await exists(join(inner, "src/a.txt")), true);
    assert.equal(await exists(join(inner, "untracked.txt")), true);
    assert.match(result.text, /dist kept: holds a git repository/u);
    assert.equal(await exists(join(run.repository, "node_modules")), false);
  }));

test("a worktree without its .git file skips the run: git would answer for the parent repository", () =>
  withPruneState(async (state) => {
    const run = await addOldFailedRun(state, {
      worktree: true,
      tracked: { "dist/keep.js": "one\n" },
    });
    assert.ok(run.worktree);
    await write(join(run.worktree, "dist/keep.js"), "two\n");
    await rm(join(run.worktree, ".git"));
    const result = await prune(state, [], clock);
    assert.equal(await exists(join(run.worktree, "dist/keep.js")), true);
    assert.match(result.text, /skipped: .*is not its own git checkout/u);
  }));

test("an unignored nested repository is not walked: its tracked dist/ stays", () =>
  withPruneState(async (state) => {
    const run = await addOldFailedRun(state);
    const vendor = join(run.repository, "vendor");
    await nestedRepository(vendor, "dist/src.js");
    const result = await prune(state, [], clock);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await exists(join(vendor, "dist/src.js")), true);
    assert.equal(await exists(join(run.repository, "node_modules")), false);
  }));

test("an ignored dependency directory that holds a repository stays, and is named", () =>
  withPruneState(async (state) => {
    const run = await addOldFailedRun(state);
    const clone = join(run.repository, "node_modules", ".cache", "clone");
    await nestedRepository(clone, "a.js");
    const result = await prune(state, [], clock);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await exists(join(clone, "a.js")), true);
    assert.match(result.text, /node_modules kept: holds a git repository/u);
    assert.equal(await exists(join(run.repository, ".venv")), false);
  }));

test("a leftover worktree under tmp/ is passed over, not reported as a failed removal", () =>
  withPruneState(async (state) => {
    const run = await addOldFailedRun(state);
    const leftover = join(run.runDirectory, "tmp", "leftover");
    git(
      run.repository,
      "worktree",
      "add",
      "-q",
      "--detach",
      leftover,
      run.head,
    );
    await write(join(leftover, "node_modules", "file.txt"), "kept\n");
    const result = await prune(state, [], clock);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await exists(join(leftover, "node_modules")), true);
    assert.equal(await exists(join(run.repository, "node_modules")), false);
  }));
