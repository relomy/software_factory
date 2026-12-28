// The final review: reviewer commits are re-checked, pushed with an expected-SHA lease, commented and marked ready;
// a failed final check gets a bounded correction; a moved remote head or a reviewer question leaves the PR draft.
// Fake tracker; never GitHub.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { selectedTask } from "./model-selection-fixtures.ts";
import { runTask } from "./engine.ts";
import {
  commit,
  environment,
  fakeTracker,
  options,
  prText,
  reviewPrText,
  task,
} from "./final-review-fixture.ts";
import type { TrackerEvent } from "./final-review-fixture.ts";
import { commentAt, editAt } from "./final-review-calls-fixture.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { reviewPrBody } from "./pull-request-text-fixtures.ts";
import { fields } from "./shape-parsers.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("reviewer commits are re-checked, pushed with an expected-SHA lease, commented, and marked ready", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    let reviewed: string | undefined;
    const checked: unknown[] = [];
    const events: TrackerEvent[] = [];
    const runner = {
      async run(phase: string, context: PhaseContext) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") {
          checked.push(context.head);
          return { result: "passed" };
        }
        assert.equal(phase, "review");
        assert.equal(context.currentHead, implemented);
        assert.equal(
          git(remote, "rev-parse", "refs/heads/factory/issue-9"),
          implemented,
        );
        reviewed = await commit(work, "three\n");
        return {
          result: "reviewed",
          reviewedHead: context.currentHead,
          head: reviewed,
          ...reviewPrText,
          summary: "Added a missing case",
        };
      },
    };

    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events)),
    );

    assert.ok(reviewed !== undefined);
    assert.deepEqual(checked, [implemented, reviewed]);
    assert.equal(state.status, "human-review");
    assert.equal(state.currentHead, reviewed);
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      reviewed,
    );
    assert.equal(state.publication?.commit, reviewed);
    assert.deepEqual(
      events.map((event) => (Array.isArray(event) ? event[0] : event)),
      ["create-draft", "edit", "comment", "ready"],
    );
    const comment = commentAt(events, 2);
    assert.match(comment.body, new RegExp(reviewed));
    assert.match(comment.body, /Added a missing case/);
    assert.equal(commentAt(events, 2).pullRequest.number, 7);
    const edit = editAt(events, 1);
    assert.equal(state.prTitle, prText.prTitle);
    assert.equal("title" in edit, false);
    assert.ok(edit.body.startsWith(reviewPrBody));
    assert.match(
      edit.body,
      new RegExp(
        `<!-- software-factory-run:issue-9 -->\\n<!-- software-factory-text:sha256:[0-9a-f]{64} -->\\nStarting commit: ${state.startingCommit}\\nHead: ${reviewed}\\n$`,
        "u",
      ),
    );
    assert.equal(fields(state.review, "review").readyAt !== undefined, true);
  }));

test("a review that changes nothing skips redundant checks and still marks ready", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const checked: unknown[] = [];
    const events: TrackerEvent[] = [];
    const runner = {
      async run(phase: string, context: PhaseContext) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") {
          checked.push(context.head);
          return { result: "passed" };
        }
        return {
          result: "reviewed",
          reviewedHead: context.currentHead,
          head: context.currentHead,
        };
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events)),
    );
    assert.deepEqual(checked, [implemented]);
    assert.equal(state.status, "human-review");
    assert.deepEqual(
      events.map((event) => (Array.isArray(event) ? event[0] : event)),
      ["create-draft", "comment", "ready"],
    );
  }));

for (const provider of ["codex", "claude"])
  test(`${provider}: failed final checks get a bounded correction, then another check run, then ready`, () =>
    environment(async ({ remote, work, stateDirectory }) => {
      const implemented = await commit(work, "two\n");
      let reviewed: string | undefined;
      let corrected: string | undefined;
      const events: TrackerEvent[] = [];
      const phases: string[] = [];
      const runner = {
        async run(phase: string, context: PhaseContext) {
          // The starting commit passes, so the final-check failure is attributed as introduced.
          if (context.baseline) return { result: "passed" };
          phases.push(phase);
          if (phase === "implementation")
            return { result: "implemented", head: implemented, ...prText };
          if (phase === "review") {
            reviewed = await commit(work, "three\n");
            return {
              result: "reviewed",
              reviewedHead: context.currentHead,
              head: reviewed,
              ...reviewPrText,
            };
          }
          if (phase === "correction") {
            assert.deepEqual(context.findings, ["[introduced] lint broke"]);
            corrected = await commit(work, "four\n");
            return { result: "implemented", head: corrected };
          }
          return context.head === reviewed
            ? { result: "failed", findings: ["lint broke"] }
            : { result: "passed" };
        },
      };
      const state = await selectedTask(
        provider,
        task,
        runner,
        stateDirectory,
        options(work, fakeTracker(events)),
      );
      assert.deepEqual(phases, [
        "implementation",
        "checks",
        "review",
        "checks",
        "correction",
        "checks",
      ]);
      assert.equal(state.status, "human-review");
      assert.equal(state.correctionCycles, 1);
      assert.equal(
        git(remote, "rev-parse", "refs/heads/factory/issue-9"),
        corrected,
      );
      assert.deepEqual(
        events.map((event) => (Array.isArray(event) ? event[0] : event)),
        ["create-draft", "edit", "comment", "ready"],
      );
    }));

test("a remote head that moved since publication is not overwritten and the PR stays draft", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    let foreign: string | undefined;
    const runner = {
      async run(phase: string) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        const reviewed = await commit(work, "three\n");
        git(work, "checkout", "-q", "--detach", "main");
        foreign = await commit(work, "foreign\n");
        git(
          work,
          "push",
          "-q",
          "--force",
          "origin",
          `${foreign}:refs/heads/factory/issue-9`,
        );
        git(work, "checkout", "-q", "impl");
        return {
          result: "reviewed",
          reviewedHead: implemented,
          head: reviewed,
          ...reviewPrText,
        };
      },
    };
    await assert.rejects(
      runTask(task, runner, stateDirectory, options(work, fakeTracker(events))),
    );
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      foreign,
    );
    assert.deepEqual(events, ["create-draft"]);
  }));

test("a reviewer question ends at needs-human with the PR still draft", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    const runner = {
      async run(phase: string) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        return { result: "question", questions: ["which one?"] };
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events)),
    );
    assert.equal(state.status, "needs-human");
    assert.equal(state.reasonKind, "question");
    assert.deepEqual(events, ["create-draft"]);
  }));
