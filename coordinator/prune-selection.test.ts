/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// Which runs `prune` selects and why each other run is skipped: the lease, the saved status, abandonment, publication,
// and a clean run repository. Fixture state directories only: no network, model or real state directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import {
  addCache,
  addRun,
  exists,
  prune,
  snapshot,
  withPruneState,
} from "./prune-fixture.ts";

test("refuses and removes nothing while any lease exists, naming its owner", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha" });
    for (const extra of [{}, { cleanupError: "close failed" }]) {
      await writeFile(
        join(state.stateDirectory, "active-task.lock"),
        JSON.stringify({
          taskId: "other-task",
          pid: 1,
          token: "t",
          acquiredAt: "x",
          ...extra,
        }),
      );
      const before = await snapshot(state.stateDirectory);
      const result = await prune(state);
      assert.notEqual(result.exitCode, 0);
      assert.match(result.errorText, /other-task/u);
      assert.deepEqual(await snapshot(state.stateDirectory), before);
    }
    assert.ok(await exists(join(run.repository, "node_modules")));
  }));

test("takes the lease under its own owner and releases it, also when a removal fails", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha" });
    const lock = join(state.stateDirectory, "active-task.lock");
    let held: string | undefined;
    const result = await prune(state, [], {
      remove: async () => {
        held = await import("node:fs/promises").then((fs) =>
          fs.readFile(lock, "utf8"),
        );
        throw new Error("boom");
      },
    });
    assert.equal(result.exitCode, 1);
    assert.match(held ?? "", /"taskId":"prune"/u);
    assert.equal(await exists(lock), false);
    assert.equal((await prune(state, ["--dry-run"])).exitCode, 0);
    assert.equal(await exists(lock), false);
    const real = await prune(state);
    assert.equal(real.exitCode, 0, real.text + real.errorText);
    assert.equal(await exists(lock), false);
    assert.equal(await exists(join(run.repository, "node_modules")), false);
  }));

const STATUS_REASONS: Array<[string, Record<string, unknown>, RegExp]> = [
  ["running", {}, /status running/u],
  ["needs-human", {}, /status needs-human/u],
  ["checks-failed", {}, /status checks-failed/u],
  ["failed", {}, /status failed/u],
  ["triage", {}, /status triage/u],
  ["readiness-complete", {}, /status readiness-complete/u],
  ["merged-later", {}, /unrecognized status/u],
];

test("prunes only human-review and legacy published, and skips every other status by name", () =>
  withPruneState(async (state) => {
    await addRun(state, { task: "done-review" });
    await addRun(state, { task: "done-legacy", status: "published" });
    for (const [status, record] of STATUS_REASONS)
      await addRun(state, { task: `s-${status}`, status, record });
    const result = await prune(state, ["--dry-run"]);
    assert.match(result.text, /runtime\/done-review would prune/u);
    assert.match(result.text, /runtime\/done-legacy would prune/u);
    for (const [status, , reason] of STATUS_REASONS)
      assert.match(
        result.text,
        new RegExp(`runtime/s-${status} skipped: .*${reason.source}`, "u"),
      );
  }));

test("skips a human-review run with unfinished publication recovery, attention, or a cleanup error", () =>
  withPruneState(async (state) => {
    const eligible = (head: string) => ({
      events: [{ type: "publication-started", commit: head }],
      implementationReport: {},
      sourceAssociation: {},
      report: { status: "failed" },
    });
    await addRun(state, { task: "recovery", record: eligible });
    await addRun(state, {
      task: "attention",
      record: { publicationNeedsAttention: true },
    });
    await addRun(state, { task: "unclean", record: { cleanupError: "left" } });
    const result = await prune(state, ["--dry-run"]);
    assert.match(
      result.text,
      /runtime\/recovery skipped: publication recovery/u,
    );
    assert.match(
      result.text,
      /runtime\/attention skipped: publication needs attention/u,
    );
    assert.match(result.text, /runtime\/unclean skipped: cleanup error/u);
  }));

test("keeps an abandoned execution that closed cleanly eligible", () =>
  withPruneState(async (state) => {
    await addRun(state, {
      task: "abandoned",
      record: { events: [{ type: "operator-abandoned" }] },
    });
    assert.match(
      (await prune(state, ["--dry-run"])).text,
      /runtime\/abandoned would prune/u,
    );
  }));

test("skips unpublished runs: no pull request, another commit, and review-only", () =>
  withPruneState(async (state) => {
    await addRun(state, { task: "no-pr", record: { publication: undefined } });
    await addRun(state, {
      task: "moved",
      record: {
        publication: { pullRequest: { number: 7 }, commit: "f".repeat(40) },
      },
    });
    await addRun(state, {
      task: "review-only",
      record: { publication: undefined, reviewedPullRequest: 3 },
    });
    await addRun(state, {
      task: "explore",
      record: {
        kind: "explore",
        runId: "explore",
        terminationReason: "completed",
      },
    });
    const result = await prune(state, ["--dry-run"]);
    for (const task of ["no-pr", "moved", "review-only"])
      assert.match(
        result.text,
        new RegExp(`runtime/${task} skipped: unpublished`, "u"),
      );
    assert.match(
      result.text,
      /runtime\/explore skipped: Explore run has not finished/u,
    );
  }));

test("skips a dirty run, a moved task ref and an unreadable worktree, but prunes with only ignored files", () =>
  withPruneState(async (state) => {
    const modified = await addRun(state, {
      task: "modified",
      tracked: { "a.txt": "a\n" },
    });
    await writeFile(join(modified.repository, "a.txt"), "changed\n");
    const untracked = await addRun(state, {
      task: "untracked",
      worktree: true,
    });
    await writeFile(join(untracked.worktree!, "new.txt"), "new\n");
    const moved = await addRun(state, { task: "moved-ref" });
    git(moved.repository, "commit", "-q", "--allow-empty", "-m", "more");
    git(
      moved.repository,
      "update-ref",
      moved.record.runRepository ? `refs/heads/factory/moved-ref` : "",
      "HEAD",
    );
    const unreadable = await addRun(state, {
      task: "unreadable",
      worktree: true,
    });
    git(unreadable.repository, "worktree", "list");
    await import("node:fs/promises").then((fs) =>
      fs.rm(unreadable.worktree!, { recursive: true }),
    );
    const ignoredOnly = await addRun(state, { task: "ignored-only" });
    await mkdir(join(ignoredOnly.repository, "__pycache__"));
    await writeFile(join(ignoredOnly.repository, "__pycache__", "x.pyc"), "x");
    const result = await prune(state, ["--dry-run"]);
    for (const task of ["modified", "untracked", "moved-ref", "unreadable"])
      assert.match(
        result.text,
        new RegExp(`runtime/${task} skipped: dirty`, "u"),
      );
    assert.match(result.text, /runtime\/ignored-only would prune/u);
    const real = await prune(state);
    assert.equal(real.exitCode, 0, real.text + real.errorText);
    for (const run of [modified, untracked, moved, unreadable])
      assert.equal(await exists(join(run.repository, "node_modules")), true);
    assert.equal(await exists(join(untracked.worktree!, "node_modules")), true);
    assert.equal(
      await exists(join(ignoredOnly.repository, "__pycache__")),
      false,
    );
    assert.equal(
      await exists(join(ignoredOnly.repository, "node_modules")),
      false,
    );
  }));

test("skips a run directory no record names, untouched", () =>
  withPruneState(async (state) => {
    await mkdir(
      join(
        state.stateDirectory,
        "runtime",
        "orphan",
        "repository",
        "node_modules",
      ),
      { recursive: true },
    );
    const before = await snapshot(state.stateDirectory);
    const result = await prune(state);
    assert.match(result.text, /runtime\/orphan skipped: no record/u);
    assert.deepEqual(await snapshot(state.stateDirectory), before);
  }));

test("pairs the cache with the dependency directories of a task's runs", () =>
  withPruneState(async (state) => {
    const held: Awaited<ReturnType<typeof addRun>>[] = [];
    const resumable: Array<[string, Record<string, unknown>, string]> = [
      ["checks-failed", {}, "checks-failed"],
      ["running", {}, "running"],
      [
        "failed",
        { runRepository: { status: "initialized" }, implementationReport: {} },
        "failed",
      ],
      ["human-review", { cleanupError: "left" }, "human-review"],
    ];
    for (const [name, record, status] of resumable) {
      const task = `held-${name}`;
      held.push(await addRun(state, { task }));
      await addRun(state, {
        task,
        directory: `${task}-other`,
        archivedAs: "11111111-1111-4111-8111-111111111111",
        status,
        record,
      });
      await addCache(state, task);
    }
    const free = "free";
    const freed = await addRun(state, { task: free });
    await addRun(state, {
      task: free,
      directory: `${free}-r1`,
      archivedAs: "22222222-2222-4222-8222-222222222222",
      status: "needs-human",
      record: {
        reasonKind: "question",
        finishedAt: "2026-12-01T00:00:00.000Z",
      },
    });
    await addCache(state, free);
    const result = await prune(state);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    for (const run of held)
      for (const name of ["node_modules", ".venv"])
        assert.equal(await exists(join(run.repository, name)), true);
    for (const [name] of resumable) {
      assert.match(
        result.text,
        new RegExp(`runtime/held-${name} skipped: cache`, "u"),
      );
      assert.equal(
        await exists(join(state.stateDirectory, "cache", `held-${name}`)),
        true,
      );
    }
    assert.match(result.text, /runtime\/free pruned/u);
    assert.equal(
      await exists(join(state.stateDirectory, "cache", free)),
      false,
    );
    for (const name of ["node_modules", ".venv"])
      assert.equal(await exists(join(freed.repository, name)), false);
  }));

test("counts nothing for a run skipped after one of its checkouts was already walked", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha", worktree: true });
    await writeFile(
      join(run.repository, ".git", "info", "exclude"),
      "build\n",
      { flag: "a" },
    );
    const unreadable = join(run.worktree!, "build");
    await mkdir(unreadable);
    await chmod(unreadable, 0);
    try {
      const result = await prune(state, ["--dry-run"]);
      assert.match(result.text, /runtime\/alpha skipped: error: .*EACCES/u);
      assert.doesNotMatch(result.text, /skipped: dirty/u);
      assert.match(result.text, /would free at most 0 bytes/u);
    } finally {
      await chmod(unreadable, 0o700);
    }
  }));

test("reports a run directory no record names even when a record names a same-named directory elsewhere", () =>
  withPruneState(async (state) => {
    await addRun(state, {
      task: "alpha",
      record: (head) => ({
        runRepository: {
          status: "initialized",
          repositoryPath: join(
            state.stateDirectory,
            "elsewhere",
            "orphan",
            "repository",
          ),
          currentHead: head,
          startingCommit: head,
          taskRef: "refs/heads/factory/alpha",
        },
      }),
    });
    await mkdir(join(state.stateDirectory, "runtime", "orphan", "repository"), {
      recursive: true,
    });
    const result = await prune(state, ["--dry-run"]);
    assert.match(result.text, /runtime\/orphan skipped: no record/u);
  }));

test("an interrupt stops the removals after the current path, releases the lease and exits non-zero", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha" });
    const listening = process.listenerCount("SIGINT");
    const known = new Set(process.listeners("SIGINT"));
    let removed = 0;
    const result = await prune(state, [], {
      remove: async (path) => {
        removed++;
        for (const listener of process.listeners("SIGINT"))
          if (!known.has(listener)) listener("SIGINT");
        await rm(path, { recursive: true, force: true });
      },
    });
    assert.equal(removed, 1);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.errorText, /interrupted by SIGINT/u);
    assert.equal(
      await exists(join(state.stateDirectory, "active-task.lock")),
      false,
    );
    assert.equal(process.listenerCount("SIGINT"), listening);
    const left = [".venv", "node_modules"].filter((name) =>
      existsSync(join(run.repository, name)),
    );
    assert.equal(left.length, 1);
  }));

test("skips a run outside runtime when there is no runtime directory, instead of aborting the command", () =>
  withPruneState(async (state) => {
    await addRun(state, {
      task: "alpha",
      record: (head) => ({
        runRepository: {
          status: "initialized",
          repositoryPath: join(state.stateDirectory, "elsewhere", "repository"),
          currentHead: head,
          startingCommit: head,
          taskRef: "refs/heads/factory/alpha",
        },
      }),
    });
    await mkdir(join(state.stateDirectory, "elsewhere", "repository"), {
      recursive: true,
    });
    await rm(join(state.stateDirectory, "runtime"), { recursive: true });
    const result = await prune(state, ["--dry-run"]);
    assert.equal(result.errorText, "");
    assert.equal(result.exitCode, 0, result.text);
    assert.match(
      result.text,
      /elsewhere skipped: run directory is outside runtime/u,
    );
  }));

test("an interrupt still reports the runs, the summary and the freed bytes, with the interrupted run partly pruned", () =>
  withPruneState(async (state) => {
    const first = await addRun(state, { task: "alpha" });
    const second = await addRun(state, { task: "beta" });
    const known = new Set(process.listeners("SIGINT"));
    let removed = 0;
    const free = [1_000_000, 1_500_000];
    const result = await prune(state, [], {
      statfs: async () => ({ bavail: free.shift() ?? 1_500_000, bsize: 1 }),
      remove: async (path) => {
        removed++;
        for (const listener of process.listeners("SIGINT"))
          if (!known.has(listener)) listener("SIGINT");
        await rm(path, { recursive: true, force: true });
      },
    });
    assert.equal(removed, 1);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.errorText, /interrupted by SIGINT/u);
    assert.doesNotMatch(result.errorText, /Prune failed/u);
    assert.match(
      result.text,
      new RegExp(`${first.runDirectory} partly pruned`, "u"),
    );
    assert.match(
      result.text,
      new RegExp(`${second.runDirectory} skipped: interrupted`, "u"),
    );
    assert.match(result.text, /partly pruned 1, skipped 1/u);
    assert.match(result.text, /freed 500000 bytes/u);
    for (const name of ["node_modules", ".venv"])
      assert.equal(await exists(join(second.repository, name)), true);
    assert.equal(
      await exists(join(state.stateDirectory, "active-task.lock")),
      false,
    );
  }));

test("an unreadable cache directory stops the command before any removal instead of splitting the pair", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha" });
    await addCache(state, "alpha");
    const cacheRoot = join(state.stateDirectory, "cache");
    await chmod(cacheRoot, 0);
    try {
      const result = await prune(state);
      assert.notEqual(result.exitCode, 0);
      assert.match(result.errorText, /EACCES/u);
    } finally {
      await chmod(cacheRoot, 0o700);
    }
    for (const name of ["node_modules", ".venv"])
      assert.equal(await exists(join(run.repository, name)), true);
    assert.equal(await exists(join(cacheRoot, "alpha")), true);
  }));

test("plans one run directory once when its records spell the path differently", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha" });
    await addCache(state, "alpha");
    const link = join(state.stateDirectory, "runtime-link");
    await symlink(join(state.stateDirectory, "runtime"), link);
    await mkdir(join(state.stateDirectory, "archive", "alpha"), {
      recursive: true,
    });
    await writeFile(
      join(
        state.stateDirectory,
        "archive",
        "alpha",
        "33333333-3333-4333-8333-333333333333.json",
      ),
      JSON.stringify({
        ...run.record,
        runRepository: {
          ...(run.record.runRepository as object),
          repositoryPath: join(link, "alpha", "repository"),
        },
      }),
    );
    const result = await prune(state);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.match(result.text, /runs: total 1, pruned 1, partly pruned 0/u);
    assert.equal(await exists(join(run.repository, ".venv")), false);
  }));

test("holds the cache and every dependency directory of a task while another run of the task is skipped", () =>
  withPruneState(async (state) => {
    const published = await addRun(state, { task: "alpha" });
    const retry = await addRun(state, {
      task: "alpha",
      directory: "alpha-r2",
      archivedAs: "44444444-4444-4444-8444-444444444444",
    });
    await writeFile(join(retry.repository, "dirty.txt"), "x\n");
    const cache = await addCache(state, "alpha");
    const result = await prune(state);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.match(
      result.text,
      new RegExp(
        `${published.runDirectory} skipped: cache held: ${retry.runDirectory} skipped`,
        "u",
      ),
    );
    assert.match(result.text, /alpha-r2 skipped: dirty/u);
    assert.equal(await exists(cache), true);
    for (const run of [published, retry])
      for (const name of ["node_modules", ".venv"])
        assert.equal(await exists(join(run.repository, name)), true);
  }));
