/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// `prune --remove-checkouts`: a successful run's checkout goes only when nothing in it is work. Each keep test breaks
// exactly one condition of the rule, so it fails when that check is removed. Fixture state directories, temporary git
// repositories and an injected clock only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import {
  addCache,
  addRun,
  exists,
  prune,
  withPruneState,
} from "./prune-fixture.ts";
import type { PruneState, RunFixture } from "./prune-fixture.ts";
import { removeEntry } from "./prune-storage.ts";

const NOW = new Date("2027-01-10T12:00:00.000Z");
const DAY = 24 * 60 * 60_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const OLD = ago(5 * DAY + 60_000);
const YOUNG = ago(5 * DAY - 60_000);
const clock = { now: () => NOW };
const FLAG = ["--remove-checkouts"];

const oldRun = (
  state: PruneState,
  task: string,
  extra: Partial<Parameters<typeof addRun>[1]> = {},
) =>
  addRun(state, {
    task,
    record: { finishedAt: OLD },
    directories: ["node_modules"],
    ...extra,
  });

const checkout = (run: RunFixture) => run.repository;
const withFlag = (state: PruneState, extra: string[] = []) =>
  prune(state, [...FLAG, ...extra], clock);

// A commit made in `repository` on top of `base`, on a branch of its own, leaving HEAD where it was.
function commitOnBranch(repository: string, branch: string, file: string) {
  const head = git(repository, "rev-parse", "HEAD");
  git(repository, "checkout", "-q", "-b", branch, head);
  git(repository, "commit", "-q", "--allow-empty", "-m", file);
  const made = git(repository, "rev-parse", "HEAD");
  git(repository, "checkout", "-q", "--detach", head);
  return made;
}

async function assertKept(state: PruneState, run: RunFixture, reason: RegExp) {
  const result = await withFlag(state);
  assert.equal(await exists(checkout(run)), true, result.text);
  assert.match(
    result.text,
    new RegExp(`checkout kept: .*${reason.source}`, "u"),
  );
  assert.equal(result.exitCode, 0, result.errorText);
}

test("a clean checkout of an old successful run goes; everything else of the run stays", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    await mkdir(join(run.runDirectory, "diagnostics"), { recursive: true });
    await mkdir(join(run.runDirectory, "explore-evidence"), {
      recursive: true,
    });
    await writeFile(join(run.runDirectory, "explore-evidence", "e.txt"), "e");
    const result = await withFlag(state);
    assert.equal(result.exitCode, 0, result.errorText);
    assert.equal(await exists(checkout(run)), false);
    assert.equal(await exists(`${checkout(run)}.removing`), false);
    assert.equal(await exists(run.recordPath), true);
    assert.equal(await exists(join(run.runDirectory, "diagnostics")), true);
    assert.equal(
      await exists(join(run.runDirectory, "explore-evidence", "e.txt")),
      true,
    );
    assert.match(result.text, /checkout removed: /u);
    assert.match(result.text, /checkouts: removed 1, kept 0, failed 0/u);
  });
});

test("without the flag a checkout is never removed", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const result = await prune(state, [], clock);
    assert.equal(await exists(checkout(run)), true);
    assert.doesNotMatch(result.text, /checkout/u);
  });
});

test("--dry-run lists the checkout it would remove and the reason for each it keeps, and removes nothing", async () => {
  await withPruneState(async (state) => {
    const clean = await oldRun(state, "clean");
    const dirty = await oldRun(state, "dirty");
    await writeFile(join(dirty.repository, "notes.txt"), "work\n");
    const result = await withFlag(state, ["--dry-run"]);
    assert.equal(result.exitCode, 0, result.errorText);
    assert.match(
      result.text,
      new RegExp(
        `${clean.runDirectory} checkout would remove: ${clean.repository}`,
        "u",
      ),
    );
    assert.match(
      result.text,
      new RegExp(`${dirty.runDirectory} checkout kept: .*is not clean`, "u"),
    );
    assert.match(result.text, /checkouts: would remove 1, kept 1/u);
    assert.equal(await exists(clean.repository), true);
    assert.equal(await exists(dirty.repository), true);
  });
});

test("the checkout of a squash-merged run whose branch is deleted goes", async () => {
  await withPruneState(async (state) => {
    // The published head is two commits above the start; the branch is deleted after the squash merge.
    const run = await oldRun(state, "t");
    git(run.repository, "checkout", "-q", "-b", "factory/t-work");
    git(run.repository, "commit", "-q", "--allow-empty", "-m", "one");
    git(run.repository, "commit", "-q", "--allow-empty", "-m", "two");
    const pushed = git(run.repository, "rev-parse", "HEAD");
    git(run.repository, "checkout", "-q", "--detach", run.head);
    git(run.repository, "branch", "-q", "-D", "factory/t-work");
    const recorded = run.record.runRepository;
    assert.ok(isRecord(recorded));
    await rewriteRecord(run, {
      currentHead: pushed,
      runRepository: { ...recorded, currentHead: pushed },
      publication: { pullRequest: { number: 7 }, commit: pushed },
    });
    const result = await withFlag(state);
    assert.equal(await exists(checkout(run)), false, result.text);
  });
});

async function rewriteRecord(run: RunFixture, fields: Record<string, unknown>) {
  const saved: unknown = JSON.parse(await readFile(run.recordPath, "utf8"));
  assert.ok(typeof saved === "object" && saved !== null);
  await writeFile(
    run.recordPath,
    JSON.stringify({ ...saved, ...fields }, null, 2),
  );
}

test("runs that did not succeed, young runs and folders without a record keep their checkout", async () => {
  await withPruneState(async (state) => {
    const failed = await addRun(state, {
      task: "failed",
      status: "failed",
      record: { finishedAt: OLD },
    });
    const young = await addRun(state, {
      task: "young",
      record: { finishedAt: YOUNG },
    });
    const unrecorded = join(
      state.stateDirectory,
      "runtime",
      "stray",
      "repository",
    );
    await mkdir(unrecorded, { recursive: true });
    const result = await withFlag(state);
    assert.equal(await exists(failed.repository), true);
    assert.equal(await exists(young.repository), true);
    assert.equal(await exists(unrecorded), true);
    assert.match(
      result.text,
      /checkout kept: the run did not end successfully/u,
    );
    assert.match(
      result.text,
      /checkout kept: the run ended 5 days ago or less/u,
    );
  });
});

test("a run still eligible for publication recovery keeps its checkout", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", {
      record: { finishedAt: OLD, cleanupError: "left" },
    });
    await assertKept(state, run, /did not end successfully/u);
  });
});

test("staged, unstaged and untracked files each keep the checkout", async () => {
  for (const make of [
    async (run: RunFixture) => {
      await writeFile(join(run.repository, "new.txt"), "x");
      git(run.repository, "add", "new.txt");
    },
    async (run: RunFixture) => {
      await writeFile(join(run.repository, ".gitignore"), "changed\n");
    },
    async (run: RunFixture) => {
      await writeFile(join(run.repository, "untracked.txt"), "x");
    },
  ])
    await withPruneState(async (state) => {
      const run = await oldRun(state, "t");
      await make(run);
      await assertKept(state, run, /is not clean/u);
    });
});

test("an ignored file that is not regenerable keeps the checkout; regenerable and build output do not", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", {
      directories: ["node_modules", "dist"],
    });
    await writeFile(
      join(run.repository, ".git", "info", "exclude"),
      "*.local\n",
    );
    await writeFile(join(run.repository, "secret.local"), "token\n");
    await assertKept(
      state,
      run,
      /ignored file that is not regenerable: secret\.local/u,
    );
  });
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", {
      directories: ["node_modules", ".venv"],
      tracked: { "app/App.csproj": "<Project/>" },
    });
    await mkdir(join(run.repository, "app", "bin"), { recursive: true });
    await writeFile(
      join(run.repository, ".git", "info", "exclude"),
      "bin/\nobj/\n",
    );
    await writeFile(join(run.repository, "app", "bin", "App.dll"), "x");
    const result = await withFlag(state);
    assert.equal(await exists(run.repository), false, result.text);
  });
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    await mkdir(join(run.repository, "tools", "bin"), { recursive: true });
    await writeFile(join(run.repository, ".git", "info", "exclude"), "bin/\n");
    await writeFile(join(run.repository, "tools", "bin", "run.sh"), "x");
    await assertKept(
      state,
      run,
      /ignored file that is not regenerable: tools\/bin\/run\.sh/u,
    );
  });
});

test("an unpushed commit on another branch keeps the checkout", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    commitOnBranch(run.repository, "side", "unpushed");
    await assertKept(state, run, /is not published/u);
  });
});

test("a remote-tracking ref is no proof that a commit is published", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const made = commitOnBranch(run.repository, "side", "unpushed");
    git(run.repository, "update-ref", "refs/remotes/origin/side", made);
    git(run.repository, "branch", "-q", "-D", "side");
    await assertKept(state, run, /is not published/u);
  });
});

test("a tag on an unpublished commit keeps the checkout", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const made = commitOnBranch(run.repository, "side", "unpushed");
    git(run.repository, "branch", "-q", "-D", "side");
    git(run.repository, "update-ref", "refs/tags/keep", made);
    git(run.repository, "reflog", "expire", "--expire=now", "--all");
    await assertKept(state, run, /is not published/u);
  });
});

test("a commit only a detached HEAD holds keeps the checkout", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    git(run.repository, "checkout", "-q", "--detach");
    git(run.repository, "commit", "-q", "--allow-empty", "-m", "detached work");
    git(run.repository, "reflog", "expire", "--expire=now", "--all");
    await assertKept(state, run, /is not published/u);
  });
});

test("a commit only the reflog holds keeps the checkout", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    commitOnBranch(run.repository, "side", "lost");
    git(run.repository, "branch", "-q", "-D", "side");
    const result = await withFlag(state);
    assert.equal(await exists(run.repository), true, result.text);
    assert.match(result.text, /checkout kept: .*is not published/u);
  });
});

test("a stash keeps the checkout", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    await writeFile(join(run.repository, ".gitignore"), "changed\n");
    git(run.repository, "stash", "push", "-q");
    // The stash commit is unpublished too; the stash reason comes first.
    await assertKept(state, run, /holds a stash/u);
  });
});

test("every operation in progress keeps the checkout, in the repository and in a worktree", async () => {
  const files = [
    "MERGE_HEAD",
    "REBASE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "BISECT_START",
  ];
  const directories = ["rebase-merge", "rebase-apply", "sequencer"];
  for (const inWorktree of [false, true])
    for (const marker of [...files, ...directories])
      await withPruneState(async (state) => {
        const run = await oldRun(state, "t", { worktree: inWorktree });
        const gitDirectory = inWorktree
          ? join(run.repository, ".git", "worktrees", "t")
          : join(run.repository, ".git");
        const path = join(gitDirectory, marker);
        if (directories.includes(marker)) await mkdir(path);
        else await writeFile(path, `${run.head}\n`);
        await assertKept(state, run, /shows an operation in progress/u);
      });
});

test("a lock file keeps the checkout, in the repository and in a worktree", async () => {
  for (const [directory, name] of [
    [["refs", "heads"], "x.lock"],
    [[], "gc.pid"],
    [[], "index.lock"],
    [["worktrees", "t"], "index.lock"],
  ] as const)
    await withPruneState(async (state) => {
      const run = await oldRun(state, "t", { worktree: true });
      await writeFile(join(run.repository, ".git", ...directory, name), "");
      await assertKept(state, run, /is a lock file/u);
    });
});

test("an extra worktree with work in it keeps the checkout; a clean one at a published commit does not", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", { worktree: true });
    assert.ok(run.worktree);
    await writeFile(join(run.worktree, "wip.txt"), "x");
    await assertKept(state, run, /is not clean/u);
  });
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", { worktree: true });
    assert.ok(run.worktree);
    git(run.worktree, "commit", "-q", "--allow-empty", "-m", "worktree work");
    await assertKept(state, run, /is not published/u);
  });
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", { worktree: true });
    const result = await withFlag(state);
    assert.equal(await exists(run.repository), false, result.text);
  });
});

test("a nested repository and a submodule inside a regenerable folder keep the checkout", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const nested = join(run.repository, "node_modules", "pkg");
    await mkdir(nested, { recursive: true });
    git(nested, "init", "-q");
    await assertKept(state, run, /holds another git repository/u);
  });
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const nested = join(run.repository, "node_modules", "sub");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, ".git"), "gitdir: ../../../elsewhere\n");
    await assertKept(state, run, /holds another git repository/u);
  });
});

test("a folder that cannot be read keeps the checkout", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const locked = join(run.repository, "node_modules", "locked");
    await mkdir(locked, { recursive: true });
    await chmod(locked, 0o000);
    try {
      await assertKept(state, run, /cannot be read/u);
    } finally {
      await chmod(locked, 0o755);
    }
  });
});

test("a checkout whose objects another checkout borrows stays", async () => {
  await withPruneState(async (state) => {
    const lender = await oldRun(state, "lender");
    const borrower = await oldRun(state, "borrower", {
      record: { finishedAt: YOUNG },
    });
    const info = join(borrower.repository, ".git", "objects", "info");
    await mkdir(info, { recursive: true });
    await writeFile(
      join(info, "alternates"),
      `${join(lender.repository, ".git", "objects")}\n`,
    );
    await assertKept(state, lender, /borrows the objects of this checkout/u);
  });
});

test("an alternates entry that cannot be resolved keeps the checkout", async () => {
  await withPruneState(async (state) => {
    const other = await oldRun(state, "other", {
      record: { finishedAt: YOUNG },
    });
    const info = join(other.repository, ".git", "objects", "info");
    await mkdir(info, { recursive: true });
    await writeFile(join(info, "alternates"), "/nonexistent/objects\n");
    const lender = await oldRun(state, "lender");
    const result = await withFlag(state);
    assert.equal(await exists(lender.repository), true, result.text);
  });
});

test("a symlinked checkout is kept", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const real = join(state.stateDirectory, "elsewhere");
    await removeEntry(run.repository);
    await mkdir(real);
    await symlink(real, run.repository);
    const result = await withFlag(state);
    assert.equal(await exists(real), true, result.text);
    assert.equal(await exists(run.repository), true);
  });
});

test("safety is checked again just before the removal", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    // The dependency directory goes first; work appears while it does.
    const result = await prune(state, FLAG, {
      ...clock,
      remove: async (path) => {
        await removeEntry(path);
        await writeFile(join(run.repository, "late.txt"), "late work");
      },
    });
    assert.equal(await exists(run.repository), true, result.text);
    assert.match(result.text, /checkout kept: .*is not clean/u);
  });
});

test("an interrupted removal is reported, is not taken for work or a usable checkout, and the next prune finishes it", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const removing = `${run.repository}.removing`;
    const first = await prune(state, FLAG, {
      ...clock,
      remove: async (path) => {
        if (!path.endsWith(".removing")) return removeEntry(path);
        await rm(join(path, ".git"), { recursive: true });
        throw new Error("disk went away");
      },
    });
    assert.equal(first.exitCode, 1, first.text);
    assert.match(
      first.text,
      /checkout removal failed: disk went away; .*\.removing is left/u,
    );
    assert.equal(await exists(run.repository), false);
    assert.equal(await exists(removing), true);
    const dry = await withFlag(state, ["--dry-run"]);
    assert.match(dry.text, /checkout would finish removing: .*\.removing/u);
    assert.doesNotMatch(dry.text, /checkout kept/u);
    const second = await withFlag(state);
    assert.equal(second.exitCode, 0, second.errorText + second.text);
    assert.equal(await exists(removing), false);
    assert.match(second.text, /checkout removed: /u);
    const third = await withFlag(state);
    assert.match(third.text, /already gone 1/u);
  });
});

test("a removed checkout does not hold its task's other runs or cache back", async () => {
  await withPruneState(async (state) => {
    const first = await oldRun(state, "t", {
      directory: "run-1",
      archivedAs: "first",
    });
    const second = await oldRun(state, "t", { directory: "run-2" });
    const cache = await addCache(state, "t");
    await rm(first.repository, { recursive: true });
    const result = await prune(state, FLAG, clock);
    assert.match(result.text, /run-1 skipped: checkout removed/u);
    assert.doesNotMatch(result.text, /error:/u);
    assert.equal(await exists(join(second.repository, "node_modules")), false);
    assert.equal(await exists(cache), false);
  });
});

test("without the flag a run whose checkout is missing still holds its task's other runs and cache", async () => {
  await withPruneState(async (state) => {
    const first = await oldRun(state, "t", {
      directory: "run-1",
      archivedAs: "first",
    });
    const second = await oldRun(state, "t", { directory: "run-2" });
    const cache = await addCache(state, "t");
    await rm(first.repository, { recursive: true });
    const result = await prune(state, [], clock);
    assert.match(result.text, /run-1 skipped: error:/u);
    assert.equal(await exists(join(second.repository, "node_modules")), true);
    assert.equal(await exists(cache), true);
  });
});

test("a clean filter the checkout configures is not run while it is read", async () => {
  for (const dryRun of [true, false])
    await withPruneState(async (state) => {
      const run = await oldRun(state, "t");
      const marker = join(state.stateDirectory, "filter-ran");
      await writeFile(
        join(run.repository, ".git", "info", "attributes"),
        "* filter=x\n",
      );
      git(
        run.repository,
        "config",
        "filter.x.clean",
        `sh -c 'touch ${marker}; cat'`,
      );
      // A tracked file whose stat differs from the index is read through its filter by `git status`.
      const [tracked] = git(run.repository, "ls-files").split("\n");
      assert.ok(tracked);
      const file = join(run.repository, tracked);
      await writeFile(file, await readFile(file));
      await utimes(file, new Date(), new Date(Date.now() + 60_000));
      const result = await withFlag(state, dryRun ? ["--dry-run"] : []);
      assert.equal(await exists(marker), false, result.text);
    });
});
