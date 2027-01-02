// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import {
  publicationSummary,
  retainedPublicationCommit,
} from "./publication-summary.ts";
import { initializeRunRepository } from "./run-repository.ts";
import { SAVED_AND_UNRECOGNIZED_STATUSES } from "./saved-status-fixture.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

type SavedState = Parameters<typeof retainedPublicationCommit>[0] & {
  events?: unknown[];
};

const otherCommit = "b".repeat(40);

// A saved run whose publication started at a real commit of a real run repository: the task ref and the
// retained publication ref both hold it, and the state and the run repository both record it as the head.
async function publishedRun(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-pub-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = createScratchRepo(join(root, "source"));
  await writeFile(join(source, "f.txt"), "one\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "one");
  const taskRef = "refs/heads/factory-work";
  const storage = await initializeRunRepository({
    sourcePath: source,
    startingCommit: git(source, "rev-parse", "HEAD"),
    runId: "run-1",
    taskId: "issue-8",
    taskRef,
    directory: join(root, "runtime"),
    git,
    record: async () => {},
  });
  const { repositoryPath } = storage;
  git(repositoryPath, "config", "user.email", "factory@example.invalid");
  git(repositoryPath, "config", "user.name", "Factory Test");
  git(repositoryPath, "commit", "-q", "--allow-empty", "-m", "implementation");
  const head = git(repositoryPath, "rev-parse", "HEAD");
  const retainedRef = `refs/factory/publication/${head}`;
  git(repositoryPath, "update-ref", taskRef, head);
  git(repositoryPath, "update-ref", retainedRef, head);
  const state: SavedState = {
    currentHead: head,
    runRepository: { ...storage, currentHead: head },
    events: [
      {
        type: "publication-started",
        branch: "factory/work",
        commit: head,
        retainedRef,
      },
    ],
  };
  const dropTaskRef = () =>
    git(repositoryPath, "update-ref", "-d", taskRef, head);
  const dropRetainedRef = () =>
    git(repositoryPath, "update-ref", "-d", retainedRef, head);
  const intentAt = (commit: string, ref = retainedRef): SavedState => ({
    ...state,
    events: [
      {
        type: "publication-started",
        branch: "factory/work",
        commit,
        retainedRef: ref,
      },
    ],
  });
  return { state, head, retainedRef, dropTaskRef, dropRetainedRef, intentAt };
}

const COULD_NOT_BE_DETERMINED = "could not be determined";
const UNAVAILABLE = "unavailable for recovery";
const UNAVAILABLE_IN_REPOSITORY =
  "unavailable for recovery in the recorded run repository";

test("a saved run with no publication-started event has a retained commit that could not be determined", async (t) => {
  const { state } = await publishedRun(t);
  for (const events of [undefined, [], [{ type: "resume" }]]) {
    const saved: SavedState = { ...state, events };
    assert.equal(retainedPublicationCommit(saved), COULD_NOT_BE_DETERMINED);
  }
});

test("a run repository that records another head than the saved run, or none, is unavailable for recovery", async (t) => {
  const { state } = await publishedRun(t);
  assert.equal(
    retainedPublicationCommit({
      ...state,
      runRepository: { ...state.runRepository, currentHead: otherCommit },
    }),
    UNAVAILABLE,
  );
  assert.equal(
    retainedPublicationCommit({ ...state, runRepository: undefined }),
    UNAVAILABLE,
  );
});

test("a saved head that is neither the publication intent's commit nor the published commit is unavailable for recovery", async (t) => {
  const { intentAt } = await publishedRun(t);
  // No published commit at all: only the intent can vouch for the head.
  assert.equal(retainedPublicationCommit(intentAt(otherCommit)), UNAVAILABLE);
  assert.equal(
    retainedPublicationCommit({
      ...intentAt(otherCommit),
      publication: { commit: "c".repeat(40) },
    }),
    UNAVAILABLE,
  );
});

test("a saved head at the publication intent's commit is available while the task ref holds it, whatever commit was published", async (t) => {
  const { state } = await publishedRun(t);
  assert.equal(retainedPublicationCommit(state), "available");
  assert.equal(
    retainedPublicationCommit({
      ...state,
      publication: { commit: otherCommit },
    }),
    "available",
  );
});

test("a saved head at the published commit is available when it differs from the intent's commit", async (t) => {
  const { head, intentAt } = await publishedRun(t);
  assert.equal(
    retainedPublicationCommit({
      ...intentAt(otherCommit),
      publication: { commit: head },
    }),
    "available",
  );
});

test("with the task ref gone, the intent's retained ref keeps its commit available", async (t) => {
  const { state, dropTaskRef } = await publishedRun(t);
  dropTaskRef();
  assert.equal(retainedPublicationCommit(state), "available");
});

test("with the task ref gone, a head that is only the published commit is offered no retained ref", async (t) => {
  const { head, retainedRef, intentAt, dropTaskRef } = await publishedRun(t);
  dropTaskRef();
  // The intent names the retained ref of the head, but its commit is another one: the ref belongs to the intent's
  // commit, so it is not offered for a head that is merely the published commit.
  assert.equal(
    retainedPublicationCommit({
      ...intentAt(otherCommit, retainedRef),
      publication: { commit: head },
    }),
    UNAVAILABLE_IN_REPOSITORY,
  );
});

test("a run repository that cannot be reopened is unavailable for recovery in the recorded run repository", async (t) => {
  const { state, dropTaskRef, dropRetainedRef } = await publishedRun(t);
  dropTaskRef();
  dropRetainedRef();
  assert.equal(retainedPublicationCommit(state), UNAVAILABLE_IN_REPOSITORY);
});

test("only a human-review end is summarized as completed, with the pull request as the next step", () => {
  type Saved = Parameters<typeof publicationSummary>[0] & {
    unreadableReview?: unknown;
    reasonKind?: string;
  };
  // Every status a saved record can hold, and one this code does not know.
  const statuses = SAVED_AND_UNRECOGNIZED_STATUSES;
  const stoppedInChecks = { stoppedAt: "checks", next: INSPECT_LOG };
  for (const status of statuses) {
    const saved: Saved = { status, failedPhase: "checks" };
    const { stoppedAt, next } = publicationSummary(saved);
    assert.deepEqual(
      { stoppedAt, next },
      status === "human-review" ? COMPLETED : stoppedInChecks,
      status,
    );
  }
  // An unreadable review result still ended human-review.
  const unreadable: Saved = {
    status: "human-review",
    failedPhase: "checks",
    unreadableReview: { error: "unreadable", comment: null },
  };
  const { stoppedAt, next } = publicationSummary(unreadable);
  assert.deepEqual({ stoppedAt, next }, COMPLETED);
  const invalidResult: Saved = {
    status: "failed",
    reasonKind: "invalid-result",
    failedPhase: "checks",
    unreadableReview: { error: "unreadable", comment: "abc" },
  };
  const summary = publicationSummary(invalidResult);
  assert.deepEqual(
    { stoppedAt: summary.stoppedAt, next: summary.next },
    stoppedInChecks,
  );
});

const INSPECT_LOG = "Inspect the coordinator log for the saved outcome.";
const COMPLETED = {
  stoppedAt: "completed",
  next: "See the pull request for the outcome.",
};

test("a workflow-file refusal is summarized as stopped at branch publication, with manual publishing next", () => {
  const { stoppedAt, next } = publicationSummary({
    status: "failed",
    failedPhase: "publication",
    failedStage: "workflow-files-need-human",
    publicationNeedsAttention: false,
  });
  assert.match(
    stoppedAt ?? "",
    /^branch publication: .*\.github\/workflows\//u,
  );
  assert.match(next, /retained commit .*steps in the issue report/u);
});

test("a run that ended at its task branch reservation is summarized as stopped there", () => {
  const { stoppedAt } = publicationSummary({
    status: "failed",
    failedPhase: "branch-reservation",
    failedStage: "branch-reservation",
  });
  assert.equal(stoppedAt, "branch-reservation");
});

test("a publication a signal cancelled is not summarized as one with a blocker", async (t) => {
  const { state } = await publishedRun(t);
  const saved = {
    ...state,
    status: "failed",
    failedPhase: "publication",
    publicationNeedsAttention: true,
    implementationReport: { summary: "done" },
    sourceAssociation: { repo: "owner/repo", issue: 8 },
  };
  assert.match(publicationSummary(saved).next, /^Resolve the blocker /u);
  const { stoppedAt, recoverability, next } = publicationSummary({
    ...saved,
    stopSignal: "SIGINT",
  });
  assert.deepEqual(
    { stoppedAt, recoverability, next },
    {
      stoppedAt: "cancelled before it finished",
      recoverability: "available",
      next: "Reapply agent:implement if the work is still wanted; that resumes publication.",
    },
  );
});
