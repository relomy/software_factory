// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { completeReview, createGitPublisher } from "./publication.ts";
import {
  commitChange,
  environment,
  fakeTracker,
  reviewable,
} from "./publication-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("initial publication force-replaces a stale remote branch; later updates use an expected-SHA lease", () =>
  environment(async ({ remote, work }) => {
    const publisher = createGitPublisher({
      secrets: () => [],
      repositoryPath: work,
    });
    const main = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "stale");
    const stale = await commitChange(work, "stale\n");
    git(work, "push", "-q", "origin", "stale:refs/heads/factory/x");
    git(work, "checkout", "-q", "main");
    git(work, "checkout", "-q", "-b", "fresh", main);
    const fresh = await commitChange(work, "fresh\n");

    await publisher.publishBranch({
      branch: "factory/x",
      commit: fresh,
      startingCommit: main,
    });
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/x"), fresh);
    assert.notEqual(fresh, stale);

    const next = await commitChange(work, "next\n");
    await assert.rejects(
      publisher.publishBranch({
        branch: "factory/x",
        commit: next,
        startingCommit: main,
        expectedRemoteSha: stale,
      }),
    );
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/x"), fresh);
    await publisher.publishBranch({
      branch: "factory/x",
      commit: next,
      startingCommit: main,
      expectedRemoteSha: fresh,
    });
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/x"), next);
  }));

test("retention survives removing the task branch, and recovery cannot race an independent branch creation", () =>
  environment(async ({ remote, work }) => {
    const publisher = createGitPublisher({
      secrets: () => [],
      repositoryPath: work,
    });
    const startingCommit = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "task");
    const commit = await commitChange(work, "retained\n");
    const runRepository = { repositoryPath: work };
    const ref = await publisher.retainCommit({ runRepository, commit });
    assert.equal(await publisher.retainCommit({ runRepository, commit }), ref);
    git(work, "checkout", "-q", "main");
    git(work, "branch", "-D", "task");
    assert.equal(git(work, "rev-parse", ref), commit);

    git(work, "push", "-q", "origin", "main:refs/heads/factory/issue-8");
    await assert.rejects(
      publisher.publishBranch({
        branch: "factory/issue-8",
        commit,
        startingCommit,
        requireAbsent: true,
      }),
    );
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-8"),
      startingCommit,
    );
  }));

test("review completion without in-memory publication derives its lease from the remote and never force-pushes", () =>
  environment(async ({ remote, work }) => {
    const main = git(work, "rev-parse", "main");
    const published = await commitChange(work, "two\n");
    git(
      work,
      "push",
      "-q",
      "origin",
      `${published}:refs/heads/factory/issue-8`,
    );
    const reviewed = await commitChange(work, "three\n");
    const events: string[] = [];
    const tracker = {
      ...fakeTracker([]),
      async postReviewComment() {
        events.push("comment");
        return { id: 1 };
      },
      async findPullRequest() {
        return { number: 3, url: "u", draft: true };
      },
    };
    const publication = {
      git: createGitPublisher({ secrets: () => [], repositoryPath: work }),
      tracker,
    };
    const result = await completeReview({
      publication,
      ...reviewable(reviewed, { startingCommit: main }),
    });
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-8"),
      reviewed,
    );
    assert.equal(result.commit, reviewed);

    // A remote that moved underneath the retry is refused rather than overwritten.
    git(work, "checkout", "-q", "-b", "other", main);
    const rival = await commitChange(work, "rival\n");
    git(
      work,
      "push",
      "-q",
      "--force",
      "origin",
      `${rival}:refs/heads/factory/issue-8`,
    );
    git(work, "checkout", "-q", "-");
    const racing = {
      ...publication,
      git: {
        ...publication.git,
        async remoteBranchSha(
          args: Parameters<typeof publication.git.remoteBranchSha>[0],
        ) {
          const sha = await publication.git.remoteBranchSha(args);
          git(
            work,
            "push",
            "-q",
            "--force",
            "origin",
            `${reviewed}:refs/heads/factory/issue-8`,
          );
          return sha;
        },
      },
    };
    await assert.rejects(
      completeReview({
        publication: racing,
        ...reviewable(await commitChange(work, "four\n"), {
          startingCommit: main,
        }),
      }),
    );
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-8"),
      reviewed,
    );
    assert.deepEqual(events, ["comment"]);
  }));

test("review completion with no remote branch to lease against fails instead of force-pushing", () =>
  environment(async ({ remote, work }) => {
    const main = git(work, "rev-parse", "main");
    const head = await commitChange(work, "two\n");
    const publication = {
      git: createGitPublisher({ secrets: () => [], repositoryPath: work }),
      tracker: fakeTracker([]),
    };
    await assert.rejects(
      completeReview({
        publication,
        ...reviewable(head, { startingCommit: main }),
      }),
      /no remote branch/i,
    );
    assert.equal(git(remote, "branch", "--list", "factory/*"), "");
  }));
