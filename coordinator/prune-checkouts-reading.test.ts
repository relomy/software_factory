/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// `prune --remove-checkouts`: how a checkout is read. What git lists or hides must neither keep a checkout that holds
// nothing nor let one that holds work go. Fixture state directories, temporary git repositories and an injected clock only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { addRun, exists, prune, withPruneState } from "./prune-fixture.ts";
import type { PruneState } from "./prune-fixture.ts";

const NOW = new Date("2027-01-10T12:00:00.000Z");
const OLD = new Date(NOW.getTime() - 5 * 24 * 60 * 60_000 - 60_000);
const clock = { now: () => NOW };

const oldRun = (
  state: PruneState,
  task: string,
  extra: Partial<Parameters<typeof addRun>[1]> = {},
) =>
  addRun(state, {
    task,
    record: { finishedAt: OLD.toISOString() },
    directories: ["node_modules"],
    ...extra,
  });

const withFlag = (state: PruneState, extra: string[] = []) =>
  prune(state, ["--remove-checkouts", ...extra], clock);

test("a large ignored dependency folder does not keep the checkout, in a dry run or the first prune", async () => {
  for (const dryRun of [true, false])
    await withPruneState(async (state) => {
      const run = await oldRun(state, "t");
      // The listing of ignored paths is over a mebibyte, more than a default child-process buffer holds.
      const folder = join(run.repository, "node_modules", "p");
      await mkdir(folder, { recursive: true });
      for (let index = 0; index < 6000; index++)
        await writeFile(join(folder, `${"x".repeat(200)}-${index}.js`), "");
      const result = await withFlag(state, dryRun ? ["--dry-run"] : []);
      assert.equal(result.exitCode, 0, result.errorText);
      assert.doesNotMatch(result.text, /could not be judged/u);
      assert.equal(await exists(run.repository), dryRun, result.text);
      assert.match(
        result.text,
        new RegExp(
          `checkouts: ${dryRun ? "would remove" : "removed"} 1, kept 0`,
          "u",
        ),
      );
    });
});

// Writes `entry` into the alternates file of `borrower`, a checkout of its own.
async function borrowFrom(borrower: string, entry: string) {
  const info = join(borrower, ".git", "objects", "info");
  await mkdir(info, { recursive: true });
  await writeFile(join(info, "alternates"), `${entry}\n`);
}

test("an alternates entry naming other objects does not keep a checkout", async () => {
  await withPruneState(async (state) => {
    const other = await oldRun(state, "other", {
      record: { finishedAt: new Date(NOW.getTime() - 60_000).toISOString() },
    });
    const elsewhere = join(state.stateDirectory, "elsewhere", "objects");
    await mkdir(elsewhere, { recursive: true });
    await borrowFrom(other.repository, elsewhere);
    const lender = await oldRun(state, "lender");
    const result = await withFlag(state);
    assert.equal(await exists(lender.repository), false, result.text);
  });
});

test("a relative alternates entry naming this checkout's objects keeps it", async () => {
  await withPruneState(async (state) => {
    const borrower = await oldRun(state, "borrower", {
      record: { finishedAt: new Date(NOW.getTime() - 60_000).toISOString() },
    });
    const lender = await oldRun(state, "lender");
    const objects = (repository: string) => join(repository, ".git", "objects");
    await borrowFrom(
      borrower.repository,
      relative(objects(borrower.repository), objects(lender.repository)),
    );
    const result = await withFlag(state);
    assert.equal(await exists(lender.repository), true, result.text);
    assert.match(result.text, /borrows the objects of this checkout/u);
  });
});

test("an edit git is told to ignore keeps the checkout", async () => {
  for (const flag of ["--skip-worktree", "--assume-unchanged"])
    await withPruneState(async (state) => {
      const run = await oldRun(state, "t", { tracked: { "a.txt": "start\n" } });
      git(run.repository, "update-index", flag, "a.txt");
      await writeFile(join(run.repository, "a.txt"), "work\n");
      // `git status` says nothing of the edit.
      assert.equal(git(run.repository, "status", "--porcelain"), "");
      const result = await withFlag(state);
      assert.equal(await exists(run.repository), true, result.text);
      assert.match(result.text, /checkout kept: .*a\.txt/u);
    });
});

test("a worktree outside the checkout keeps it, so the worktree is not left without its git directory", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const outside = join(run.runDirectory, "other-worktree");
    git(run.repository, "worktree", "add", "-q", "--detach", outside, run.head);
    const result = await withFlag(state);
    assert.equal(await exists(run.repository), true, result.text);
    assert.match(result.text, /checkout kept: .*is outside the checkout/u);
  });
});
