// Explicit repair of a stale activity label for safely ended engine work, at the coordinator command seam: injected
// tracker, temporary directories, real engine executions. Never a model, GitHub or the real home directory.
// This file: other records in the canonical directory, and the evidence that the execution ended.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { SOURCE } from "./activity-fixtures.mjs";
import { LABEL, recordRunEnd } from "./activity-repair-fixtures.mjs";
import {
  createProcessDiagnostics,
  endedRun,
  fakeTracker,
  savedState,
  stuckTracker,
  withCanonical,
} from "./activity-repair-typed-fixtures.ts";
import { repair } from "./activity-repair-fixture-actions.ts";

const otherRefusals: Record<string, [unknown, RegExp]> = {
  "a running execution": [
    {
      taskId: "task-b",
      status: "running",
      sourceAssociation: SOURCE,
      history: [],
      events: [],
    },
    /task-b.json is an unresolved running execution/,
  ],
  "a crashed unassociated legacy record": [
    { taskId: "task-b", status: "running", history: [], events: [] },
    /legacy, no source association/,
  ],
  "a corrupt record": ["{ not json", /corrupt or unreadable/],
  "an Explore record without final-end evidence": [
    { taskId: "task-b", kind: "explore", terminationReason: "normal" },
    /without trustworthy final-end evidence/,
  ],
};

for (const [name, [record, pattern]] of Object.entries(otherRefusals)) {
  test(`old ended A cannot clear its label while another record is ${name}, even with no lease present`, () =>
    withCanonical(async ({ canonical }) => {
      await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
      // B crashed and the operator manually cleared its lease: only saved facts remain.
      await writeFile(
        join(canonical, "task-b.json"),
        typeof record === "string" ? record : JSON.stringify(record)
      );
      const tracker = fakeTracker({ labels: [LABEL] });
      await assert.rejects(repair(canonical, { tracker }), pattern);
      assert.deepEqual(tracker.calls, []);
    }));
}

test("a terminal outcome alone does not prove cleanup: an unended process record needs an acknowledgement, which is saved", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, {
      tracker: stuckTracker([LABEL]),
      unfinished: true,
    });
    const tracker = fakeTracker({ labels: [LABEL] });
    await assert.rejects(
      repair(canonical, { tracker }),
      /no correlated record that the process ended/
    );
    assert.deepEqual(tracker.calls, []);

    const outcome = await repair(canonical, {
      tracker,
      acknowledgeUncertainty: "inspected: no process remains",
    });
    assert.equal(outcome.status, "confirmed");
    assert.deepEqual(tracker.labels, []);
    const saved = await savedState(canonical, "task-a");
    const event = saved.events.at(-1)!;
    assert.equal(event.type, "activity-repair");
    assert.equal(event.status, "confirmed");
    assert.equal(event.acknowledgement, "inspected: no process remains");
  }));

test("a later same-task attempt is distinguished: repair uses only the current attempt", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, {
      scenarioName: "checks-failed",
      tracker: stuckTracker([LABEL]),
    });
    const first = (await savedState(canonical, "task-a")).activity.attempt;
    await endedRun(canonical, {
      scenarioName: "human-review",
      resumeChecks: true,
      tracker: stuckTracker([LABEL]),
    });
    const tracker = fakeTracker({ labels: [LABEL] });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "confirmed");
    const saved = await savedState(canonical, "task-a");
    assert.notEqual(saved.activity.attempt, first);
    assert.equal(saved.activity.sync.attempt, saved.activity.attempt);
    assert.deepEqual(
      saved.activityHistory.map((entry) => entry.attempt),
      [first]
    );
    assert.equal(saved.activityHistory[0]!.sync.source, undefined);
  }));

test("readiness publication and answer-pin side files in the canonical directory do not block repair", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker(["bug", LABEL]) });
    await writeFile(
      join(canonical, "publication-parent-readiness-1.json"),
      JSON.stringify({ taskId: "parent", status: "published", comment: {} })
    );
    await writeFile(
      join(canonical, "answer-parent-comment-201.json"),
      JSON.stringify({ taskId: "parent", commentId: "201", revisions: [] })
    );
    const tracker = fakeTracker({ labels: ["bug", LABEL] });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "confirmed");
    assert.deepEqual(tracker.labels, ["bug"]);
  }));

test("damaged readiness artifacts in the canonical directory do not block repair", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker(["bug", LABEL]) });
    await writeFile(
      join(canonical, "publication-parent-readiness-1.json"),
      "{ broken"
    );
    await writeFile(join(canonical, "answer-lineage-parent.json"), "[]");
    const tracker = fakeTracker({ labels: ["bug", LABEL] });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "confirmed");
    assert.deepEqual(tracker.labels, ["bug"]);
  }));

test("a run end that names another run or another task is not proof that this process ended", () =>
  withCanonical(async ({ canonical }) => {
    const { runId } = await endedRun(canonical, {
      tracker: stuckTracker([LABEL]),
      unfinished: true,
    });
    const diagnostics = join(canonical, "diagnostics", "task-a");
    // Right task, another run; then right run, another task.
    recordRunEnd(canonical, "task-a", "run-of-another-execution");
    createProcessDiagnostics({
      diagnosticsDirectory: diagnostics,
      taskId: "task-z",
      runId,
    }).record("run-ended");
    // A matching run, but not the end event.
    createProcessDiagnostics({
      diagnosticsDirectory: diagnostics,
      taskId: "task-a",
      runId,
    }).record("run-started");
    const tracker = fakeTracker({ labels: [LABEL] });
    await assert.rejects(
      repair(canonical, { tracker }),
      /no correlated record that the process ended/
    );
    assert.deepEqual(tracker.calls, []);
    // The matching end proves it.
    recordRunEnd(canonical, "task-a", runId);
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "confirmed");
  }));
