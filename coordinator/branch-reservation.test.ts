// The task branch reservation: the git writer's `reserveBranch` against a real remote, and `reserveTaskBranch`'s flow
// decisions over a fake writer.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { reserveTaskBranch } from "./branch-reservation.ts";
import { fixture, ref } from "./publication-independent-fixtures.ts";
import { initializeRunRepository } from "./run-repository.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { parseSavedRun } from "./saved-run-validation.ts";

const branch = "factory/issue-8";

test("the reservation creates the branch at the starting commit and runs no hook", async (t) => {
  const f = await fixture(t, {
    hook: `#!/bin/sh\necho ran > "${"$"}(git rev-parse --git-dir)/hook-ran"\nexit 1\n`,
  });
  git(f.source, "update-ref", "refs/remotes/origin/main", f.startingCommit);
  const result = await f.publisher.reserveBranch({
    branch,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
  });
  assert.deepEqual(result, { outcome: "reserved" });
  assert.equal(git(f.remote, "rev-parse", ref), f.startingCommit);
  await assert.rejects(readFile(join(f.repo, ".git", "hook-ran")));
});

test("a starting commit that origin/main does not hold is not pushed", async (t) => {
  const f = await fixture(t);
  const result = await f.publisher.reserveBranch({
    branch,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
  });
  assert.deepEqual(result, { outcome: "not-published" });
  assert.throws(() => git(f.remote, "rev-parse", ref));
});

test("the reservation keeps a branch at the starting commit and leaves one that cannot fast-forward", async (t) => {
  const f = await fixture(t);
  git(f.source, "update-ref", "refs/remotes/origin/main", f.startingCommit);
  const older = git(f.source, "rev-parse", "HEAD");
  await writeFile(join(f.source, "f.txt"), "two\n");
  git(f.source, "commit", "-q", "-am", "two");
  const newer = git(f.source, "rev-parse", "HEAD");
  git(f.source, "reset", "-q", "--hard", older);
  git(f.source, "push", "-q", "origin", `${older}:${ref}`);
  assert.equal(git(f.remote, "rev-parse", ref), older);
  // Already at the starting commit: nothing to do.
  assert.deepEqual(
    await f.publisher.reserveBranch({
      branch,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
    }),
    { outcome: "reserved" },
  );
  // A branch with commits the starting commit lacks cannot fast-forward: it stays.
  git(f.source, "push", "-q", "--force", "origin", `${newer}:${ref}`);
  assert.deepEqual(
    await f.publisher.reserveBranch({
      branch,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
    }),
    { outcome: "not-reserved" },
  );
  assert.equal(git(f.remote, "rev-parse", ref), newer);
});

test("a retry fast-forwards the branch an earlier run left behind", async (t) => {
  const f = await fixture(t);
  // The earlier run's reservation, then `main` moves and the retry starts from the new tip.
  git(f.source, "push", "-q", "origin", `${f.startingCommit}:${ref}`);
  await writeFile(join(f.source, "f.txt"), "two\n");
  git(f.source, "commit", "-q", "-am", "two");
  const newer = git(f.source, "rev-parse", "HEAD");
  git(f.source, "update-ref", "refs/remotes/origin/main", newer);
  const runRepository = await initializeRunRepository({
    sourcePath: f.source,
    startingCommit: newer,
    runId: "run-2",
    taskId: "issue-8",
    taskRef: "refs/heads/factory-work",
    directory: join(f.root, "retry"),
    git,
    record: async () => {},
  });
  assert.deepEqual(
    await f.publisher.reserveBranch({
      branch,
      startingCommit: newer,
      runRepository,
    }),
    { outcome: "reserved" },
  );
  assert.equal(git(f.remote, "rev-parse", ref), newer);
});

test("a push that reaches the remote but reports failure counts as reserved", async (t) => {
  const f = await fixture(t);
  git(f.source, "update-ref", "refs/remotes/origin/main", f.startingCommit);
  const real = execFileSync("/bin/sh", ["-c", "command -v git"]);
  const bin = join(f.root, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "git"),
    `#!/bin/sh\n'${real.toString().trim()}' "$@"\nstatus=$?\n[ "$1" = push ] && { echo pushed >> '${join(f.root, "pushes")}'; exit 1; }\nexit $status\n`,
    { mode: 0o700 },
  );
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  t.after(() => {
    process.env.PATH = previous;
  });
  assert.deepEqual(
    await f.publisher.reserveBranch({
      branch,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
    }),
    { outcome: "reserved" },
  );
  // The push did report failure, so the outcome comes from reading the branch back.
  assert.equal(await readFile(join(f.root, "pushes"), "utf8"), "pushed\n");
  assert.equal(git(f.remote, "rev-parse", ref), f.startingCommit);
});

test("a push that fails with no branch on the remote reports a failure", async (t) => {
  const f = await fixture(t);
  git(f.source, "update-ref", "refs/remotes/origin/main", f.startingCommit);
  git(f.source, "remote", "set-url", "origin", join(f.root, "missing.git"));
  const result = await f.publisher.reserveBranch({
    branch,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
  });
  assert.equal(result.outcome, "failed");
});

test("a destination the publication refuses reports a failure instead of throwing", async (t) => {
  const f = await fixture(t);
  git(f.source, "update-ref", "refs/remotes/origin/main", f.startingCommit);
  git(
    f.source,
    "remote",
    "set-url",
    "origin",
    "https://user:pw@github.com/o/r.git",
  );
  const result = await f.publisher.reserveBranch({
    branch,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
  });
  assert.equal(result.outcome, "failed");
});

const run = () =>
  parseSavedRun(
    {
      taskId: "issue-8",
      status: "running",
      startingCommit: "a".repeat(40),
      currentHead: "a".repeat(40),
      correctionCycles: 0,
      history: [],
      checkAttempts: [],
      events: [],
      reviewedHeads: [],
      runRepository: {
        repositoryPath: "/run",
        status: "initialized",
        currentHead: "a".repeat(40),
      },
    },
    { taskId: "issue-8", origin: "new" },
  );

type Reservation =
  | { outcome: "reserved" | "not-reserved" | "not-published" }
  | { outcome: "failed"; error: string };

const scope = (
  outcome: Reservation,
  extra: { reviewPullRequest?: unknown; noWriter?: boolean } = {},
) => {
  const calls: string[] = [];
  const state = run();
  return {
    calls,
    state,
    request: {
      state,
      statePath: join(
        process.env.TMPDIR ?? "",
        `reservation-${Math.random()}.json`,
      ),
      task: { id: "issue-8" },
      publication: extra.noWriter
        ? undefined
        : {
            git: {
              reserveBranch: async (request: { branch: string }) => {
                calls.push(`reserve ${request.branch}`);
                return outcome;
              },
            },
          },
      reviewPullRequest: extra.reviewPullRequest,
      acceptOnce: () => calls.push("accept"),
    },
  };
};

test("a reserved run records the reservation and continues", async () => {
  const { calls, state, request } = scope({ outcome: "reserved" });
  assert.equal(await reserveTaskBranch(request), undefined);
  assert.deepEqual(calls, ["reserve factory/issue-8"]);
  assert.equal(state.branchReserved, true);
});

test("a branch left at another commit continues and says the branch was not reserved", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "error", (...parts: unknown[]) => {
    lines.push(parts.join(" "));
  });
  const { state, request } = scope({ outcome: "not-reserved" });
  assert.equal(await reserveTaskBranch(request), undefined);
  assert.equal(state.branchReserved, false);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /factory\/issue-8 not reserved.*another commit/u);
});

test("a review of a pull request and a run without writers reserve nothing", async () => {
  for (const extra of [{ reviewPullRequest: {} }, { noWriter: true }]) {
    const { calls, request } = scope({ outcome: "reserved" }, extra);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Serial cases.
    assert.equal(await reserveTaskBranch(request), undefined);
    assert.deepEqual(calls, []);
  }
});

test("a failed reservation accepts the run, then ends it failed", async () => {
  const { calls, request } = scope({ outcome: "failed", error: "git push; x" });
  const ended = await reserveTaskBranch(request);
  assert.equal(ended?.status, "failed");
  assert.equal(
    (ended as { failedStage?: string }).failedStage,
    "branch-reservation",
  );
  assert.equal((ended as { error?: string }).error, "git push; x");
  assert.deepEqual(calls, ["reserve factory/issue-8", "accept"]);
});

test("a starting commit that origin/main does not hold continues and says the branch was not reserved", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "error", (...parts: unknown[]) => {
    lines.push(parts.join(" "));
  });
  const { state, request } = scope({ outcome: "not-published" });
  assert.equal(await reserveTaskBranch(request), undefined);
  assert.equal(state.branchReserved, false);
  assert.match(
    lines.join("\n"),
    /factory\/issue-8 not reserved.*origin\/main/u,
  );
});
