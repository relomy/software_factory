// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { describeEndedRun } from "./cli-output.ts";
import { runTask } from "./engine.ts";
import {
  coordinatorIdentity,
  editedHead,
  read,
  task,
  withEnvironment,
} from "./engine-run-repository-fixtures.ts";
import { gitAt, implemented } from "./engine-fixtures.ts";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import {
  publicationActivity,
  retryAnswer,
  withoutReasonKind,
} from "./checks-failed-kinds-fixture.ts";

// A git writer fake that shares a property with the publication's weak git type.
type FakeGit = ReturnType<typeof gitAt> & {
  retainCommit?: undefined;
  publishBranch?: (request: { commit: string }) => Promise<unknown>;
};

interface HeadContext {
  currentHead: string;
}

// A reopened run repository, which is the recorded one as it stands.
const hasHead = (repository: unknown): repository is { currentHead: string } =>
  isRecord(repository) && typeof repository.currentHead === "string";
const reopenRecorded = (repository: unknown) => {
  assert.ok(hasHead(repository));
  return repository;
};

// The head the saved run started from.
const startingCommitOf = (saved: Record<string, unknown>) => {
  assert.ok(typeof saved.startingCommit === "string");
  return saved.startingCommit;
};

test("the head being published is recorded durably before the push", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    const recorded: Record<string, unknown>[] = [];
    const interruptedPush: FakeGit = {
      ...gitAt(() => null),
      async publishBranch() {
        const { events } = await read(stateDirectory);
        assert.ok(Array.isArray(events));
        recorded.push(
          ...events
            .filter(isRecord)
            .filter((event) => event.type === "publication-started"),
        );
        throw new Error("push interrupted");
      },
    };
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase: string, context: HeadContext) {
            if (phase === "implementation")
              return {
                result: "implemented",
                head: editedHead,
                prTitle: "feat: update behavior",
                prSummary: "Change\n\n```text\nsave\n```",
                prEvidence: "Before and after",
                prMergeDanger: "Door and scope",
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
            git: interruptedPush,
            tracker: {},
          },
        },
      ),
      /push interrupted/u,
    );
    assert.deepEqual(
      recorded.map((event) => event.commit),
      [editedHead],
    );

    const saved = await read(stateDirectory);
    saved.runNumber = 3;
    const phases: string[] = [];
    const resumedGit: FakeGit = gitAt(() => editedHead);
    const recovery = {
      coordinatorIdentity,
      resumePublication: true,
      reopenRunRepository: reopenRecorded,
      activity: {
        source: { repo: "owner/repo", issue: 42 },
        skipReason: "fixture",
        createTracker: () => ({}),
        canonicalDirectory: stateDirectory,
      },
      publication: {
        git: resumedGit,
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
      JSON.stringify(saved),
    );
    const runner = {
      async run(phase: string, context: HeadContext) {
        phases.push(phase);
        assert.equal(context.currentHead, editedHead);
        return { result: "passed" };
      },
    };
    const resumed = await runTask(
      { ...task, input: { head: startingCommitOf(saved), comments: [] } },
      runner,
      stateDirectory,
      recovery,
    );
    assert.deepEqual(phases, ["checks"]);
    assert.ok(resumed.publication?.pullRequest);
    assert.equal(resumed.publication.commit, editedHead);
    assert.equal(resumed.publication.pullRequest.number, 7);
  }));

test("report recovery verifies the final reviewed commit without writing to the branch or PR", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    const finalHead = "5".repeat(40);
    let remoteHead: string | null | undefined;
    const pr = { number: 7, draft: true, state: "open" };
    let recovering = false;
    const reportBodies: string[] = [];
    // The body the reporter last published; a recovery that published none fails here.
    const lastReportBody = () => {
      const body = reportBodies.at(-1);
      assert.ok(body !== undefined);
      return body;
    };
    const publishingGit: FakeGit = {
      ...gitAt(() => remoteHead),
      async publishBranch({ commit }: { commit: string }) {
        assert.equal(recovering, false);
        remoteHead = commit;
      },
    };
    const options = {
      coordinatorIdentity,
      activity: {
        source: { repo: "owner/repo", issue: 42 },
        skipReason: "fixture",
        createTracker: () => ({}),
        canonicalDirectory: stateDirectory,
      },
      publication: {
        git: publishingGit,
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
          async publish({ body }: { body: string }) {
            if (!recovering) throw new Error("outcome report failed");
            reportBodies.push(body);
            return { status: "published", commentId: null };
          },
        },
      },
    };
    const prText = {
      prTitle: "feat: update behavior",
      prSummary: "Change\n\n```text\nsave\n```",
      prEvidence: "Before and after",
      prMergeDanger: "Door and scope",
    };
    const original = await runTask(
      task,
      {
        async run(phase: string) {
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
      },
    );
    assert.equal(original.status, "human-review");
    assert.ok(isRecord(original.report));
    assert.equal(original.report.status, "failed");
    // The run exits 1 on a `human-review` status, so the summary still says why.
    const summary = describeEndedRun({ state: original, stateDirectory });
    assert.equal(summary.error, null);
    assert.ok(summary.note);
    assert.match(summary.note, /publication needs attention/);
    assert.ok(original.publication);
    assert.equal(original.publication.commit, finalHead);
    const started = original.events.find(
      ({ type }) => type === "publication-started",
    );
    assert.ok(started && "commit" in started);
    assert.equal(started.commit, editedHead);

    recovering = true;
    const resume = () =>
      runTask(
        { ...task, input: { head: original.startingCommit } },
        {
          async run(phase: string, context: HeadContext) {
            assert.equal(phase, "checks");
            assert.equal(context.currentHead, finalHead);
            return { result: "passed" };
          },
        },
        stateDirectory,
        {
          ...options,
          resumePublication: true,
          reopenRunRepository: reopenRecorded,
        },
      );
    remoteHead = editedHead;
    await assert.rejects(
      resume(),
      /remote publication branch points to a different commit/u,
    );
    assert.doesNotMatch(lastReportBody(), /different commit/u);
    remoteHead = finalHead;
    const recovered = await resume();
    assert.deepEqual(recovered.publication, original.publication);
    assert.deepEqual(recovered.review, original.review);
    assert.equal(recovered.status, "human-review");
    assert.ok(isRecord(recovered.report));
    assert.equal(recovered.report.status, "published");
    assert.match(lastReportBody(), new RegExp(finalHead, "u"));
  }));

// The end saves no retryable cause, and retry's answer is the one it derived before checks-failed ends saved a kind.
test("checks that fail when publication is recovered end checks-failed, not retryable", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    const failingPush: FakeGit = {
      ...gitAt(() => null),
      async publishBranch() {
        throw new Error("push interrupted");
      },
    };
    const activity = {
      source: { repo: "owner/repo", issue: 42 },
      skipReason: "fixture",
      createTracker: () => ({}),
      canonicalDirectory: stateDirectory,
    };
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase: string) {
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
          publication: { git: failingPush, tracker: {} },
        },
      ),
      /push interrupted/u,
    );
    const saved = await read(stateDirectory);
    const resumedGit: FakeGit = gitAt(() => editedHead);
    const state = await runTask(
      { ...task, input: { head: startingCommitOf(saved), comments: [] } },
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
        reopenRunRepository: reopenRecorded,
        publication: {
          git: resumedGit,
          tracker: { findPullRequest: async () => null },
        },
      },
    );
    assert.equal(state.status, "checks-failed");
    assert.equal(state.reasonKind, "unknown-failures");
    assert.equal(state.failedStage, "publication-recovery-checks");
    assert.deepEqual(retryAnswer(state), publicationActivity);
    assert.deepEqual(
      retryAnswer(withoutReasonKind(state)),
      publicationActivity,
    );
  }));
