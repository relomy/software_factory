// The hook gate around the final review: it runs before the draft push and again before the post-review push, and a
// bypass that correction cannot fix ends needs-human without the push or ready. Fake tracker; never GitHub.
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
import { fields, text } from "./shape-parsers.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("the hook gate runs before the draft push and again before the post-review push", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const start = git(work, "rev-parse", "main");
    const implemented = await commit(work, "two\n");
    let reviewed: string | undefined;
    const events: TrackerEvent[] = [];
    const gateCalls: unknown[] = [];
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
    const state = await runTask(task, runner, stateDirectory, {
      ...options(work, fakeTracker(events)),
      async hookGate(range) {
        events.push("gate");
        gateCalls.push(range);
        return { detected: false, evidence: [], hookChanges: [] };
      },
    });
    assert.deepEqual(gateCalls, [
      { base: start, head: implemented },
      { base: start, head: reviewed },
    ]);
    assert.equal(state.status, "human-review");
    assert.deepEqual(
      events.map((event) => (Array.isArray(event) ? event[0] : event)),
      ["gate", "create-draft", "gate", "edit", "comment", "ready"],
    );
    assert.equal(git(remote, "rev-parse", `factory/${task.id}`), reviewed);
  }));

for (const provider of ["codex", "claude"])
  test(`${provider}: a gate that correction cannot fix before the draft push publishes nothing and ends needs-human`, () =>
    environment(async ({ remote, work, stateDirectory }) => {
      const implemented = await commit(work, "two\n");
      const events: TrackerEvent[] = [];
      const evidence = ["abc: commit-msg rejects this commit"];
      const phases: string[] = [];
      let n = 0;
      const runner = {
        async run(phase: string) {
          phases.push(phase);
          if (phase === "implementation")
            return { result: "implemented", head: implemented, ...prText };
          if (phase === "correction")
            return {
              result: "implemented",
              head: await commit(work, `fix${++n}\n`),
            };
          return { result: "passed" };
        },
      };
      const state = await selectedTask(provider, task, runner, stateDirectory, {
        ...options(work, fakeTracker(events)),
        report: { local: true },
        async hookGate() {
          return { detected: true, evidence, hookChanges: [] };
        },
      });
      assert.equal(state.status, "needs-human");
      assert.deepEqual(state.hookBypass?.evidence, evidence);
      assert.match(
        text(fields(state.report, "report").body, "report body"),
        /commit-msg rejects this commit/,
      );
      assert.deepEqual(events, []);
      assert.equal(phases.includes("review"), false);
      assert.equal(git(remote, "branch", "--list"), "");
    }));

for (const provider of ["codex", "claude"])
  test(`${provider}: a hook bypass in the reviewer's commit that correction cannot fix ends needs-human without the post-review push or ready`, () =>
    environment(async ({ remote, work, stateDirectory }) => {
      const implemented = await commit(work, "two\n");
      const events: TrackerEvent[] = [];
      const evidence = ["abc: commit-msg rejects this commit"];
      let n = 0;
      const runner = {
        async run(phase: string) {
          if (phase === "implementation")
            return { result: "implemented", head: implemented, ...prText };
          if (phase === "checks") return { result: "passed" };
          if (phase === "correction")
            return {
              result: "implemented",
              head: await commit(work, `fix${++n}\n`),
            };
          return {
            result: "reviewed",
            reviewedHead: implemented,
            head: await commit(work, "three\n"),
            ...reviewPrText,
          };
        },
      };
      const state = await selectedTask(provider, task, runner, stateDirectory, {
        ...options(work, fakeTracker(events)),
        async hookGate({ head }) {
          return head === implemented
            ? { detected: false, evidence: [], hookChanges: [] }
            : { detected: true, evidence, hookChanges: [] };
        },
      });
      assert.equal(state.status, "needs-human");
      assert.equal(state.hookBypass?.detected, true);
      assert.deepEqual(
        events.map((event) => (Array.isArray(event) ? event[0] : event)),
        ["create-draft"],
      );
      assert.equal(git(remote, "rev-parse", `factory/${task.id}`), implemented);
    }));
