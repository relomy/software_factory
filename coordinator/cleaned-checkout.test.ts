/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// Every path that reopens, resumes or publishes from a run repository refuses a checkout `prune --clean-checkouts`
// cleaned: its missing files read as deletions, and a commit of them would delete the project.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { chmod, unlink } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { isCleanedCheckout } from "./cleaned-checkout.ts";
import { hostGit } from "./host-git.ts";
import { factoryRun, markerOf, withFlag } from "./prune-checkouts-fixture.ts";
import { exists, withPruneState } from "./prune-fixture.ts";
import { retainedPublicationCommit } from "./publication-summary.ts";
import { createGitPublisher } from "./publication.ts";
import {
  reconcileRunRepository,
  reopenRunRepository,
} from "./run-repository.ts";

const REFUSAL = /prune --clean-checkouts.*retry starts a new run repository/su;

test("a cleaned checkout is refused by reopen, reconcile and every push", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    const head = run.metadata.currentHead;
    reopenRunRepository(run.metadata, { git: hostGit });
    // The reservation pushes only a commit the source holds on `origin/main`.
    git(
      run.metadata.sourcePath,
      "update-ref",
      "refs/remotes/origin/main",
      head,
    );
    const result = await withFlag(state);
    assert.equal(await exists(markerOf(run)), true, result.text);
    assert.equal(await exists(join(run.repository, "app.ts")), false);
    assert.throws(
      () => reopenRunRepository(run.metadata, { git: hostGit }),
      REFUSAL,
    );
    assert.throws(
      () => reconcileRunRepository(run.metadata, { git: hostGit }),
      REFUSAL,
    );
    const publisher = createGitPublisher({
      repositoryPath: run.metadata.sourcePath,
      secrets: () => [],
    });
    const runRepository = run.metadata;
    const branch = "factory/t";
    for (const [name, push] of Object.entries({
      remoteBranchSha: () =>
        publisher.remoteBranchSha({ branch, runRepository }),
      pushUnchecked: () =>
        publisher.pushUnchecked({
          branch,
          commit: head,
          expectedRemoteSha: head,
          runRepository,
          timeoutMs: 1000,
        }),
      publishBranch: () =>
        publisher.publishBranch({
          branch,
          commit: head,
          startingCommit: head,
          runRepository,
        }),
    }))
      await assert.rejects(push, REFUSAL, name);
    // A reservation reports a refused destination as a failed push instead of throwing.
    assert.deepEqual(
      await publisher.reserveBranch({
        branch,
        startingCommit: head,
        runRepository,
      }),
      {
        outcome: "failed",
        error: "git push; the reservation destination is not usable",
      },
    );
  });
});

test("the publication summary of a cleaned checkout says it cannot be recovered and why", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    const head = run.metadata.currentHead;
    const saved = {
      currentHead: head,
      runRepository: run.metadata,
      publication: { commit: head, pullRequest: { number: 7 } },
      events: [{ type: "publication-started", commit: head }],
    };
    assert.equal(retainedPublicationCommit(saved), "available");
    await withFlag(state);
    assert.match(
      retainedPublicationCommit(saved),
      /unavailable for recovery: .*prune --clean-checkouts/u,
    );
  });
});

test("a checkout that is only missing keeps the message it always had", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    await unlink(join(run.repository, ".git", "factory-owner.json"));
    assert.throws(
      () =>
        reopenRunRepository(
          { ...run.metadata, repositoryPath: join(run.runDirectory, "gone") },
          { git: hostGit },
        ),
      /ENOENT.*storage retained/su,
    );
  });
});

test("a marker that cannot be looked for is not taken as absent", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    await chmod(run.runDirectory, 0o000);
    try {
      assert.throws(() => isCleanedCheckout(run.repository), /EACCES/u);
    } finally {
      await chmod(run.runDirectory, 0o700);
    }
  });
});
