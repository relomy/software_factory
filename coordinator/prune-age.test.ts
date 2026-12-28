/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// The 5-day rules of `prune`: an unsuccessful run older than the cutoff loses its dependency directories and cache (A),
// a successful one loses `tmp/agent-*` and `tmp/check-*` (B), both counted from the run's end. Fixture state
// directories, temporary git repositories and an injected clock only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { issueTaskId } from "./issue-task.ts";
import {
  addCache,
  addRun,
  exists,
  prune,
  snapshot,
  withPruneState,
} from "./prune-fixture.ts";
import type { PruneState, RunFixture } from "./prune-fixture.ts";

const NOW = new Date("2027-01-10T12:00:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const OLD = ago(5 * DAY + MINUTE);
const YOUNG = ago(5 * DAY - MINUTE);
const clock = { now: () => NOW };

const issueRun = (number: number) => ({
  task: issueTaskId("owner-repo", number),
  source: { repo: "owner/repo", issue: number },
});

const KINDS = ["failed", "checks-failed", "needs-human"] as const;
const unsuccessful: Record<
  (typeof KINDS)[number],
  { status: string; record: Record<string, unknown> }
> = {
  failed: { status: "failed", record: {} },
  "checks-failed": { status: "checks-failed", record: {} },
  "needs-human": { status: "needs-human", record: { reasonKind: "question" } },
};

/** An unsuccessful `--issue` run ended at `finishedAt`, with its cache. */
async function addIssueRun(
  state: PruneState,
  number: number,
  kind: (typeof KINDS)[number],
  finishedAt: string,
) {
  const { task, source } = issueRun(number);
  const { status, record } = unsuccessful[kind];
  const run = await addRun(state, {
    task,
    status,
    record: {
      ...record,
      finishedAt,
      sourceAssociation: source,
      publication: undefined,
    },
    worktree: true,
  });
  return { run, cache: await addCache(state, task) };
}

const dependencyPaths = (run: RunFixture) =>
  [run.repository, run.worktree].flatMap((root) =>
    root === undefined ? [] : [join(root, "node_modules"), join(root, ".venv")],
  );

const allExist = async (paths: string[]) =>
  (await Promise.all(paths.map(exists))).every(Boolean);
const noneExist = async (paths: string[]) =>
  !(await Promise.all(paths.map(exists))).some(Boolean);

for (const kind of KINDS)
  test(`a ${kind} --issue run loses dependency directories and cache past 5 days, and keeps both before`, () =>
    withPruneState(async (state) => {
      const old = await addIssueRun(state, 1, kind, OLD);
      const young = await addIssueRun(state, 2, kind, YOUNG);
      const result = await prune(state, [], clock);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      assert.equal(await noneExist(dependencyPaths(old.run)), true);
      assert.equal(await exists(old.cache), false);
      assert.equal(await allExist(dependencyPaths(young.run)), true);
      assert.equal(await exists(young.cache), true);
      assert.match(
        result.text,
        new RegExp(`${young.run.runDirectory} skipped: .*5 days`, "u"),
      );
    }));

test("a review run and an Explore run that ended unsuccessfully follow the same rule", () =>
  withPruneState(async (state) => {
    const review = (finishedAt: string) => ({
      status: "failed",
      record: {
        finishedAt,
        pullRequestReview: { mergeBase: "x" },
        publication: undefined,
      },
    });
    const explore = (finalEndedAt: string) => ({
      kind: "explore",
      runId: "x",
      terminationReason: "deadline",
      finalEndedAt,
    });
    const runs = {
      oldReview: await addRun(state, { task: "old-review", ...review(OLD) }),
      youngReview: await addRun(state, {
        task: "young-review",
        ...review(YOUNG),
      }),
      oldExplore: await addRun(state, {
        task: "old-explore",
        record: explore(OLD),
      }),
      youngExplore: await addRun(state, {
        task: "young-explore",
        record: explore(YOUNG),
      }),
    };
    const result = await prune(state, [], clock);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    for (const old of [runs.oldReview, runs.oldExplore])
      assert.equal(await exists(join(old.repository, "node_modules")), false);
    for (const young of [runs.youngReview, runs.youngExplore])
      assert.equal(await exists(join(young.repository, "node_modules")), true);
  }));

test("an unsuccessful run with modified and untracked files loses only its ignored dependency directories", () =>
  withPruneState(async (state) => {
    const { task, source } = issueRun(3);
    const run = await addRun(state, {
      task,
      status: "failed",
      worktree: true,
      tracked: { "src/a.txt": "one\n", "dist/out.txt": "built\n" },
      record: { finishedAt: OLD, sourceAssociation: source },
    });
    await writeFile(join(run.repository, "src/a.txt"), "two\n");
    await writeFile(join(run.repository, "untracked.txt"), "new\n");
    const other = git(run.repository, "commit-tree", "HEAD^{tree}", "-m", "x");
    git(run.repository, "update-ref", `refs/heads/factory/${task}`, other);
    const kept = (lines: string[]) =>
      lines.filter((line) => !/(node_modules|\.venv)/u.test(line));
    const before = await snapshot(run.runDirectory);
    const result = await prune(state, [], clock);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await noneExist(dependencyPaths(run)), true);
    assert.deepEqual(kept(await snapshot(run.runDirectory)), kept(before));
    assert.equal(
      await readFile(join(run.repository, "src/a.txt"), "utf8"),
      "two\n",
    );
    assert.equal(await exists(join(run.repository, "dist/out.txt")), true);
  }));

const resumableOrHeld: [string, Record<string, unknown>][] = [
  ["a checks-failed task-file run", { status: "checks-failed" }],
  [
    "an interrupted task-file run",
    {
      status: "failed",
      runRepository: { status: "initialized" },
      implementationReport: {},
    },
  ],
  ["a checks-failed run with no association", { status: "checks-failed" }],
  ["a cleanup error", { status: "failed", cleanupError: "left" }],
  ["a running record", { status: "running" }],
  [
    "eligible publication recovery",
    {
      status: "failed",
      events: [{ type: "publication-started" }],
      implementationReport: {},
      sourceAssociation: { repo: "owner/repo", issue: 9 },
      report: { status: "failed" },
    },
  ],
];

for (const [name, record] of resumableOrHeld)
  test(`an old run keeps its cache and dependency directories with ${name}`, () =>
    withPruneState(async (state) => {
      const run = await addRun(state, {
        task: "manual-task",
        worktree: true,
        status: String(record.status),
        record: (head: string) => ({
          sourceAssociation: name.includes("no association")
            ? undefined
            : { repo: "owner/repo", issue: 77 },
          ...record,
          finishedAt: OLD,
          publication: undefined,
          ...(name === "eligible publication recovery"
            ? {
                events: [{ type: "publication-started", commit: head }],
                currentHead: head,
              }
            : {}),
        }),
      });
      const cache = await addCache(state, "manual-task");
      const before = await snapshot(state.stateDirectory);
      const result = await prune(state, [], clock);
      assert.deepEqual(await snapshot(state.stateDirectory), before);
      assert.equal(await allExist(dependencyPaths(run)), true);
      assert.equal(await exists(cache), true);
      assert.match(result.text, /skipped/u);
    }));

test("an old run with an unreadable record keeps its task's cache and directories", () =>
  withPruneState(async (state) => {
    const { task, source } = issueRun(4);
    const run = await addRun(state, {
      task,
      status: "failed",
      record: { finishedAt: OLD, sourceAssociation: source },
    });
    await addRun(state, {
      task,
      directory: "second",
      archivedAs: "55555555-5555-4555-8555-555555555555",
      status: "failed",
      record: { finishedAt: OLD, sourceAssociation: source },
    });
    await writeFile(
      join(state.stateDirectory, "archive", task, "broken.json"),
      "{",
    );
    const cache = await addCache(state, task);
    await prune(state, [], clock);
    assert.equal(await exists(cache), true);
    assert.equal(await exists(join(run.repository, "node_modules")), true);
  }));

test("a younger unsuccessful run of the same task keeps the task's cache and dependency directories", () =>
  withPruneState(async (state) => {
    const { task, source } = issueRun(5);
    const old = await addRun(state, {
      task,
      status: "failed",
      record: { finishedAt: OLD, sourceAssociation: source },
    });
    await addRun(state, {
      task,
      directory: "retry",
      archivedAs: "66666666-6666-4666-8666-666666666666",
      status: "needs-human",
      record: {
        reasonKind: "question",
        finishedAt: YOUNG,
        sourceAssociation: source,
      },
    });
    const cache = await addCache(state, task);
    const result = await prune(state, [], clock);
    assert.equal(await exists(cache), true);
    assert.equal(await exists(join(old.repository, "node_modules")), true);
    assert.match(result.text, /cache held/u);
  }));

for (const [name, cached] of [
  ["its cache and dependency directories", true],
  ["its dependency directories when it has no cache", false],
] as const)
  test(`a young failed run whose record names no run repository keeps ${name}`, () =>
    withPruneState(async (state) => {
      const { task, source } = issueRun(8);
      const old = await addRun(state, {
        task,
        status: "failed",
        record: { finishedAt: OLD, sourceAssociation: source },
      });
      await addRun(state, {
        task,
        directory: "retry",
        archivedAs: "88888888-8888-4888-8888-888888888888",
        status: "failed",
        record: {
          finishedAt: YOUNG,
          sourceAssociation: source,
          runRepository: undefined,
          publication: undefined,
        },
      });
      const cache = cached ? await addCache(state, task) : undefined;
      const result = await prune(state, [], clock);
      assert.equal(await exists(join(old.repository, "node_modules")), true);
      if (cache) assert.equal(await exists(cache), true);
      assert.match(result.text, /cache held.*5 days ago or less/u);
    }));

async function addTmp(run: RunFixture, names: string[]) {
  for (const name of names) {
    await mkdir(join(run.runDirectory, "tmp", name), { recursive: true });
    await writeFile(join(run.runDirectory, "tmp", name, "f.txt"), name);
  }
}

const TMP_NAMES = ["agent-1", "check-1", "check-2", "other-dir", "agentless"];
const TMP_REMOVED = ["agent-1", "check-1", "check-2"];

const successful = (finishedAt: string): Record<string, unknown>[] => [
  { finishedAt },
  { finishedAt, pullRequestReview: { mergeBase: "x" }, publication: undefined },
  {
    kind: "explore",
    runId: "x",
    terminationReason: "normal",
    finalEndedAt: finishedAt,
    publication: { status: "published" },
  },
];

test("a successful published, review and Explore run lose tmp/agent-* and tmp/check-* past 5 days; a younger run keeps them", () =>
  withPruneState(async (state) => {
    const olds: RunFixture[] = [];
    const youngs: RunFixture[] = [];
    for (const [index, record] of successful(OLD).entries()) {
      olds.push(await addRun(state, { task: `old-${index}`, record }));
      youngs.push(
        await addRun(state, {
          task: `young-${index}`,
          record: successful(YOUNG)[index],
        }),
      );
    }
    for (const run of [...olds, ...youngs]) await addTmp(run, TMP_NAMES);
    const outside = join(state.stateDirectory, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "keep");
    const [linked] = olds;
    assert.ok(linked);
    await symlink(outside, join(linked.runDirectory, "tmp", "agent-link"));
    const result = await prune(state, [], clock);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    for (const run of olds) {
      for (const name of TMP_REMOVED)
        assert.equal(await exists(join(run.runDirectory, "tmp", name)), false);
      for (const name of ["other-dir", "agentless"])
        assert.equal(await exists(join(run.runDirectory, "tmp", name)), true);
    }
    assert.equal(
      await exists(join(linked.runDirectory, "tmp", "agent-link")),
      false,
    );
    assert.equal(await exists(join(outside, "keep.txt")), true);
    for (const run of youngs)
      for (const name of TMP_NAMES)
        assert.equal(await exists(join(run.runDirectory, "tmp", name)), true);
  }));

test("a record without a usable end time is skipped with a named reason under both rules", () =>
  withPruneState(async (state) => {
    const failed = await addRun(state, {
      task: "no-end-a",
      status: "failed",
      record: { finishedAt: undefined },
    });
    const unparsable = await addRun(state, {
      task: "bad-end-a",
      status: "failed",
      record: { finishedAt: "yesterday" },
    });
    const published = await addRun(state, {
      task: "no-end-b",
      record: { finishedAt: undefined },
    });
    await addTmp(published, TMP_NAMES);
    const result = await prune(state, ["--dry-run"], clock);
    assert.match(result.text, /no-end-a skipped: .*no usable end time/u);
    assert.match(result.text, /bad-end-a skipped: .*no usable end time/u);
    assert.match(result.text, /no-end-b tmp skipped: .*no usable end time/u);
    await prune(state, [], clock);
    assert.equal(await exists(join(failed.repository, "node_modules")), true);
    assert.equal(
      await exists(join(unparsable.repository, "node_modules")),
      true,
    );
    assert.equal(
      await exists(join(published.runDirectory, "tmp", "agent-1")),
      true,
    );
  }));

test("an Explore record that ended without a usable end time is skipped with that reason under both rules", () =>
  withPruneState(async (state) => {
    await addRun(state, {
      task: "explore-no-final",
      record: { kind: "explore", runId: "x", terminationReason: "deadline" },
    });
    await addRun(state, {
      task: "explore-bad-final",
      record: {
        kind: "explore",
        runId: "x",
        terminationReason: "normal",
        finalEndedAt: "garbage",
        publication: { status: "published" },
      },
    });
    await addRun(state, {
      task: "explore-running",
      record: { kind: "explore", runId: "x", terminationReason: null },
    });
    const bad = await addRun(state, {
      task: "explore-bad-tmp",
      record: {
        kind: "explore",
        runId: "x",
        terminationReason: "normal",
        finalEndedAt: "garbage",
        publication: { status: "published" },
      },
    });
    await addTmp(bad, TMP_NAMES);
    const result = await prune(state, ["--dry-run"], clock);
    assert.match(
      result.text,
      /explore-no-final skipped: .*no usable end time/u,
    );
    assert.match(
      result.text,
      /explore-bad-final skipped: .*no usable end time/u,
    );
    assert.match(
      result.text,
      /explore-bad-tmp tmp skipped: no usable end time/u,
    );
    assert.match(
      result.text,
      /explore-running skipped: Explore run has not finished/u,
    );
    assert.doesNotMatch(result.text, /explore-running.*no usable end time/u);
    await prune(state, [], clock);
    assert.equal(await exists(join(bad.runDirectory, "tmp", "agent-1")), true);
  }));

test("the latest of several records names the end of a run directory", () =>
  withPruneState(async (state) => {
    const { task, source } = issueRun(6);
    const run = await addRun(state, {
      task,
      status: "failed",
      record: { finishedAt: OLD, sourceAssociation: source },
    });
    await addRun(state, {
      task,
      archivedAs: "77777777-7777-4777-8777-777777777777",
      status: "failed",
      record: { finishedAt: YOUNG, sourceAssociation: source },
    });
    await prune(state, [], clock);
    assert.equal(await exists(join(run.repository, "node_modules")), true);
  }));

test("a run that ended exactly 5 days ago is kept, and the reason does not say less than 5 days", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, {
      task: "boundary",
      status: "failed",
      record: { finishedAt: ago(5 * DAY) },
    });
    const result = await prune(state, [], clock);
    assert.equal(await exists(join(run.repository, "node_modules")), true);
    assert.match(
      result.text,
      /boundary skipped: .*; ended 5 days ago or less/u,
    );
  }));

for (const finishedAt of ["0", "2027-01-01"])
  test(`an end time of ${finishedAt} is not the form a record saves, so the run has none`, () =>
    withPruneState(async (state) => {
      const run = await addRun(state, {
        task: "loose-end",
        status: "failed",
        record: { finishedAt },
      });
      const result = await prune(state, [], clock);
      assert.equal(await exists(join(run.repository, "node_modules")), true);
      assert.match(result.text, /loose-end skipped: .*no usable end time/u);
    }));

test("a dry run lists every path of both rules and removes nothing", () =>
  withPruneState(async (state) => {
    const failed = await addIssueRun(state, 7, "failed", OLD);
    const published = await addRun(state, {
      task: "done",
      record: { finishedAt: OLD },
    });
    await addTmp(published, TMP_NAMES);
    const before = await snapshot(state.stateDirectory);
    const result = await prune(state, ["--dry-run"], clock);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.deepEqual(await snapshot(state.stateDirectory), before);
    for (const path of [
      ...dependencyPaths(failed.run),
      failed.cache,
      ...TMP_REMOVED.map((name) => join(published.runDirectory, "tmp", name)),
    ])
      assert.ok(result.out.includes(`  ${path}`), path);
    assert.equal(
      result.out.some((line) => line.includes("other-dir")),
      false,
    );
  }));
