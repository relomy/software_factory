// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  coordinatorIdentity,
  editedHead,
  read,
  task,
  withEnvironment,
} from "./engine-run-repository-fixtures.mjs";
import { implemented } from "./engine-fixtures.ts";
import {
  publicationActivity,
  retryAnswer,
  withoutReasonKind,
} from "./checks-failed-kinds-fixture.ts";
const gitAt = (head) => ({
  workflowFilesChanged: async () => [],
  remoteBranchSha: async () => head,
});
test("the head being published is recorded durably before the push", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    let recorded;
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase, context) {
            if (phase === "implementation")
              return {
                result: "implemented",
                head: editedHead,
                prTitle: "feat: update behavior",
                prBody:
                  "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
              };
            return { result: "passed", reviewedHead: context.currentHead };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          startFromMain: { repositoryPath: source },
          async initializeRunRepository({ record }) {
            await record(metadata);
            return metadata;
          },
          publication: {
            git: {
              ...gitAt(null),
              async publishBranch() {
                recorded = (await read(stateDirectory)).events.filter(
                  (event) => event.type === "publication-started"
                );
                throw new Error("push interrupted");
              },
            },
            tracker: {},
          },
        }
      ),
      /push interrupted/u
    );
    assert.deepEqual(
      recorded.map((event) => event.commit),
      [editedHead]
    );
    const saved = await read(stateDirectory);
    saved.runNumber = 3;
    const phases = [];
    const recovery = {
      coordinatorIdentity,
      resumePublication: true,
      reopenRunRepository: (repository) => repository,
      activity: {
        source: { repo: "owner/repo", issue: 42 },
        skipReason: "fixture",
      },
      publication: {
        git: gitAt(editedHead),
        tracker: {
          findPullRequest: async () => ({
            number: 7,
            draft: true,
            state: "open",
          }),
        },
      },
    };
    saved.sourceAssociation = recovery.activity.source;
    await writeFile(
      join(stateDirectory, `${task.id}.json`),
      JSON.stringify(saved)
    );
    const runner = {
      async run(phase, context) {
        phases.push(phase);
        assert.equal(context.currentHead, editedHead);
        return { result: "passed" };
      },
    };
    const resumed = await runTask(
      { ...task, input: { head: saved.startingCommit, comments: [] } },
      runner,
      stateDirectory,
      recovery
    );
    assert.deepEqual(phases, ["checks"]);
    assert.equal(resumed.publication.commit, editedHead);
    assert.equal(resumed.publication.pullRequest.number, 7);
  }));
test("report recovery verifies the final reviewed commit without writing to the branch or PR", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    const finalHead = "5".repeat(40);
    let remoteHead;
    const pr = { number: 7, draft: true, state: "open" };
    let recovering = false;
    let reportBody;
    const options = {
      coordinatorIdentity,
      activity: {
        source: { repo: "owner/repo", issue: 42 },
        skipReason: "fixture",
      },
      publication: {
        git: {
          ...gitAt(null),
          remoteBranchSha: async () => remoteHead,
          async publishBranch({ commit }) {
            assert.equal(recovering, false);
            remoteHead = commit;
          },
        },
        tracker: {
          findPullRequest: async () => ({
            ...pr,
            head: remoteHead,
            baseBranch: "main",
            crossRepository: false,
          }),
          async updatePullRequest() {
            assert.equal(recovering, false);
          },
          async postReviewComment() {
            assert.equal(recovering, false);
            return { id: 1 };
          },
          async markReady() {
            assert.equal(recovering, false);
            pr.draft = false;
            return { ...pr };
          },
        },
      },
      report: {
        issue: 42,
        reporter: {
          async publish({ body }) {
            if (!recovering) throw new Error("outcome report failed");
            reportBody = body;
            return { status: "published" };
          },
        },
      },
    };
    const prText = {
      prTitle: "feat: update behavior",
      prBody:
        "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
    };
    const original = await runTask(
      task,
      {
        async run(phase) {
          if (phase === "implementation")
            return { result: "implemented", head: editedHead, ...prText };
          if (phase === "review")
            return {
              result: "reviewed",
              reviewedHead: editedHead,
              head: finalHead,
              ...prText,
            };
          return { result: "passed" };
        },
      },
      stateDirectory,
      {
        ...options,
        startFromMain: { repositoryPath: source },
        initializeRunRepository: ({ record }) => record(metadata),
      }
    );
    assert.equal(original.status, "human-review");
    assert.equal(original.report.status, "failed");
    assert.equal(original.publication.commit, finalHead);
    assert.equal(
      original.events.find(({ type }) => type === "publication-started").commit,
      editedHead
    );
    recovering = true;
    const resume = () =>
      runTask(
        { ...task, input: { head: original.startingCommit } },
        {
          async run(phase, context) {
            assert.equal(phase, "checks");
            assert.equal(context.currentHead, finalHead);
            return { result: "passed" };
          },
        },
        stateDirectory,
        {
          ...options,
          resumePublication: true,
          reopenRunRepository: (repository) => repository,
        }
      );
    remoteHead = editedHead;
    await assert.rejects(
      resume(),
      /remote publication branch points to a different commit/u
    );
    assert.doesNotMatch(reportBody, /different commit/u);
    remoteHead = finalHead;
    const recovered = await resume();
    assert.deepEqual(recovered.publication, original.publication);
    assert.deepEqual(recovered.review, original.review);
    assert.equal(recovered.status, "human-review");
    assert.equal(recovered.report.status, "published");
    assert.match(reportBody, new RegExp(finalHead, "u"));
  }));
// The end saves no retryable cause, and retry's answer is the one it derived before checks-failed ends saved a kind.
test("checks that fail when publication is recovered end checks-failed, not retryable", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    const activity = {
      source: { repo: "owner/repo", issue: 42 },
      skipReason: "fixture",
    };
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase) {
            if (phase === "implementation") return implemented(editedHead);
            return { result: "passed" };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          activity,
          startFromMain: { repositoryPath: source },
          initializeRunRepository: ({ record }) => record(metadata),
          publication: {
            git: {
              ...gitAt(null),
              async publishBranch() {
                throw new Error("push interrupted");
              },
            },
            tracker: {},
          },
        }
      ),
      /push interrupted/u
    );
    const saved = await read(stateDirectory);
    const state = await runTask(
      { ...task, input: { head: saved.startingCommit, comments: [] } },
      {
        async run() {
          return { result: "failed", findings: ["check-01 lint"] };
        },
      },
      stateDirectory,
      {
        coordinatorIdentity,
        activity,
        resumePublication: true,
        reopenRunRepository: (repository) => repository,
        publication: {
          git: gitAt(editedHead),
          tracker: { findPullRequest: async () => null },
        },
      }
    );
    assert.equal(state.status, "checks-failed");
    assert.equal(state.reasonKind, "unknown-failures");
    assert.equal(state.failedStage, "publication-recovery-checks");
    assert.deepEqual(retryAnswer(state), publicationActivity);
    assert.deepEqual(
      retryAnswer(withoutReasonKind(state)),
      publicationActivity
    );
  }));
