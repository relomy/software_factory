// The review gate: a reviewer's structured findings and criteria decide whether the pull request is marked ready.
// Fake reviewer results through the run entry point; the fake tracker records what the operator would see.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  commit,
  environment,
  fakeTracker,
  options,
  prText,
  task,
} from "./final-review-fixture.ts";
import type { TrackerEvent } from "./final-review-fixture.ts";
import { commentAt } from "./final-review-calls-fixture.ts";
import type { PhaseContext } from "./run-task-types.ts";

const finding = {
  axis: "spec",
  title: "Dedup is missing",
  path: "src/a.ts",
  line: 12,
  body: "Two identical requests create two comments.",
  severity: "required",
  disposition: "unresolved",
  reason: "Needs a decision on the key",
};
const covered = {
  criterion: "Posts one comment",
  evidence: "tested",
  location: "a.test.ts: posts one comment",
};

async function run(review: Record<string, unknown>): Promise<{
  state: Awaited<ReturnType<typeof runTask>>;
  events: string[];
  comment: string;
}> {
  let result: Awaited<ReturnType<typeof runTask>> | undefined;
  let names: string[] = [];
  let comment = "";
  await environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    const runner = {
      async run(phase: string, context: PhaseContext) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        return { result: "reviewed", head: context.currentHead, ...review };
      },
    };
    result = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events)),
    );
    names = events.map((event) => (Array.isArray(event) ? event[0] : event));
    const at = names.indexOf("comment");
    if (at >= 0) comment = commentAt(events, at).body;
  });
  return { state: result!, events: names, comment };
}

test("a clean review marks the pull request ready and says there is nothing to check", async () => {
  const { state, events, comment } = await run({
    summary: "All good",
    findings: [],
    criteria: [covered],
  });
  assert.equal(state.status, "human-review");
  assert.ok(events.includes("ready"));
  assert.match(comment, /Check before merging/);
  assert.match(comment, /Nothing to check/);
});

test("an unresolved required finding keeps the pull request draft and ends needs-human", async () => {
  const { state, events, comment } = await run({
    summary: "One problem left",
    findings: [finding],
    criteria: [covered],
  });
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "unresolved-findings");
  assert.equal(events.includes("ready"), false);
  assert.ok(events.includes("comment"));
  assert.match(comment, /Dedup is missing/);
  assert.match(comment, /src\/a\.ts:12/);
  assert.deepEqual(state.reviewGate, {
    requiredUnresolved: 1,
    optionalDeclined: 0,
    inferredDeferred: 0,
    held: true,
  });
});

test("a missing criterion holds the pull request like an unresolved finding", async () => {
  const { state, events, comment } = await run({
    findings: [],
    criteria: [
      {
        criterion: "Refuses duplicates",
        evidence: "missing",
        location: "none",
        reason: "No test or code handles duplicates",
      },
    ],
  });
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "unresolved-findings");
  assert.equal(events.includes("ready"), false);
  assert.match(comment, /Refuses duplicates/);
});

test("an inferred criterion with a reason is ready and shown as deferred", async () => {
  const { state, events, comment } = await run({
    findings: [],
    criteria: [
      {
        criterion: "Posts after 15 minutes",
        evidence: "inferred",
        location: "src/a.ts:48",
        reason: "Only reachable through the scheduler clock",
      },
    ],
  });
  assert.equal(state.status, "human-review");
  assert.ok(events.includes("ready"));
  assert.match(comment, /Posts after 15 minutes/);
  assert.match(comment, /scheduler clock/);
  assert.equal(
    (state.reviewGate as { inferredDeferred: number }).inferredDeferred,
    1,
  );
});

test("a declined optional finding is ready and shown as declined with its reason", async () => {
  const { state, events, comment } = await run({
    findings: [
      {
        ...finding,
        severity: "optional",
        disposition: "declined",
        reason: "Not worth the churn",
      },
    ],
    criteria: [],
  });
  assert.equal(state.status, "human-review");
  assert.ok(events.includes("ready"));
  assert.match(comment, /Not worth the churn/);
});

test("a required finding marked declined is an invalid result, never a clean review", async () => {
  await assert.rejects(
    run({
      findings: [{ ...finding, disposition: "declined" }],
      criteria: [],
    }),
  );
});
