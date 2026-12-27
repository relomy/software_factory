// The reviewer's pull request text: a reviewer commit needs a valid body before it is published, a stray title is
// ignored, a question survives malformed text, and a missing or failed PR edit never marks the PR ready. Fake tracker;
// never GitHub.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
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
import { editAt } from "./final-review-calls-fixture.ts";
import { reviewPrBody } from "./pull-request-text-fixtures.ts";
import { fields, text } from "./shape-parsers.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("a reviewer commit without updated PR text ends blocked before publishing it", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    let reviewed: string | undefined;
    const runner = {
      async run(phase: string) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        reviewed = await commit(work, "three\n");
        return {
          result: "reviewed",
          reviewedHead: implemented,
          head: reviewed,
        };
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events)),
    );

    assert.equal(state.status, "failed");
    assert.match(
      text(state.reason, "reason"),
      /omitted prSummary, prEvidence and prMergeDanger/u,
    );
    assert.doesNotMatch(text(state.reason, "reason"), /prTitle/u);
    assert.equal(state.reasonKind, "invalid-pr-text");
    assert.equal(state.reasonPhase, "review");
    assert.equal(state.currentHead, reviewed);
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      implemented,
    );
    assert.deepEqual(
      events.map((event) => (Array.isArray(event) ? event[0] : event)),
      ["create-draft"],
    );
  }));

test("a reviewer commit with partial PR text ends failed without publishing", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    let reviewed: string | undefined;
    const runner = {
      async run(phase: string) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        reviewed = await commit(work, "three\n");
        return {
          result: "reviewed",
          reviewedHead: implemented,
          head: reviewed,
          prSummary: "Updated\n\n```text\nsave\n```",
          prEvidence: "Evidence only",
        };
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events)),
    );
    assert.equal(state.status, "failed");
    assert.match(text(state.reason, "reason"), /invalid PR body/u);
    assert.equal(state.reasonKind, "invalid-pr-text");
    assert.equal(state.reasonPhase, "review");
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      implemented,
    );
    assert.deepEqual(
      events.map((event) => (Array.isArray(event) ? event[0] : event)),
      ["create-draft"],
    );
  }));

for (const [name, prTitle] of [
  ["blank", "   "],
  ["multi-line", "feat: a\nsecond line"],
  ["non-string", 42],
] satisfies [string, unknown][])
  test(`a valid reviewer body with a ${name} stray prTitle publishes the body only`, () =>
    environment(async ({ work, stateDirectory }) => {
      const implemented = await commit(work, "two\n");
      const events: TrackerEvent[] = [];
      const runner = {
        async run(phase: string) {
          if (phase === "implementation")
            return { result: "implemented", head: implemented, ...prText };
          if (phase === "checks") return { result: "passed" };
          const head = await commit(work, "three\n");
          return {
            result: "reviewed",
            reviewedHead: implemented,
            head,
            ...reviewPrText,
            prTitle,
          };
        },
      };
      const state = await runTask(
        task,
        runner,
        stateDirectory,
        options(work, fakeTracker(events)),
      );
      assert.equal(state.status, "human-review");
      assert.equal(state.prTitle, prText.prTitle);
      const edit = editAt(
        events,
        events.findIndex((event) => event[0] === "edit"),
      );
      assert.equal("title" in edit, false);
      assert.ok(edit.body.startsWith(reviewPrBody));
    }));

test("a reviewer question survives malformed optional PR text", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const runner = {
      async run(phase: string) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        return {
          result: "question",
          questions: ["Which behavior should win?"],
          prTitle: "feat: tighten behavior",
          prSummary: "",
        };
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker([])),
    );
    assert.equal(state.status, "needs-human");
    assert.deepEqual(state.questions, ["Which behavior should win?"]);
  }));

test("missing PR edit capability is detected before pushing a reviewer commit", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    const tracker = fakeTracker(events);
    delete tracker.updatePullRequest;
    let reviewed: string | undefined;
    const runner = {
      async run(phase: string) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        reviewed = await commit(work, "three\n");
        return {
          result: "reviewed",
          reviewedHead: implemented,
          head: reviewed,
          ...reviewPrText,
        };
      },
    };
    await assert.rejects(
      runTask(task, runner, stateDirectory, options(work, tracker)),
      /cannot update the reviewed pull request/u,
    );
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      implemented,
    );
    assert.deepEqual(events, ["create-draft"]);
  }));

test("a failed PR edit records the pushed commit and never marks ready", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    const tracker = fakeTracker(events);
    tracker.updatePullRequest = async () => {
      events.push("edit-failed");
      throw new Error("GitHub rejected PR metadata");
    };
    let reviewed: string | undefined;
    const runner = {
      async run(phase: string) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        reviewed = await commit(work, "three\n");
        return {
          result: "reviewed",
          reviewedHead: implemented,
          head: reviewed,
          ...reviewPrText,
        };
      },
    };
    await assert.rejects(
      runTask(task, runner, stateDirectory, options(work, tracker)),
      /GitHub rejected PR metadata/u,
    );
    const saved = fields(
      JSON.parse(await readFile(join(stateDirectory, "issue-9.json"), "utf8")),
      "the saved run",
    );
    assert.equal(saved.status, "failed");
    assert.equal(fields(saved.publication, "publication").commit, reviewed);
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      reviewed,
    );
    assert.deepEqual(events, ["create-draft", "edit-failed"]);
  }));
