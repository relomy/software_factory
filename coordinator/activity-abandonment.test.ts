// Activity repair after an explicit operator abandonment of an engine execution, at the coordinator command seam:
// real engine executions, the production `abandon` and `repair-activity` code, temporary directories and an injected
// label tracker. Never a model, GitHub or the real home directory.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  LABEL,
  abandonSaved,
  crashedRun,
} from "./activity-repair-fixtures.mjs";
import {
  endedRun,
  fakeTracker,
  operations,
  stuckTracker,
  withCanonical,
} from "./activity-repair-typed-fixtures.ts";
import { savedRecord } from "./activity-record-fixtures.ts";
import type { SavedRepairRecord } from "./activity-repair-typed-fixtures.ts";
import { fields } from "./shape-parsers.ts";
// Activity repair after an explicit operator abandonment of an engine execution, at the coordinator command seam:
// the repair it allows and the abandonment evidence and records it refuses. Real engine executions, the production
// `abandon` and `repair-activity` code, temporary directories and an injected label tracker. Never a model, GitHub
// or the real home directory. Shared actions: `activity-repair-fixture-actions.ts`.
import {
  abandonEvent,
  exists,
  mutate,
  repair,
} from "./activity-repair-fixture-actions.ts";

test("crash, stranded lease, unresolved refusal, explicit abandonment, then a separately requested repair removes the stale label", () =>
  withCanonical(async ({ canonical }) => {
    const { tracker: remote, runId } = await crashedRun(canonical, {
      tracker: stuckTracker(["bug", "later-added"]),
    });
    assert.equal(remote.labels.includes(LABEL), true);

    // The crash left a running record: repair and other managed work refuse it.
    const early = fakeTracker({ labels: [...remote.labels] });
    await assert.rejects(
      repair(canonical, { tracker: early }),
      /has not ended/
    );
    assert.deepEqual(early.calls, []);

    // Explicit local abandonment never repairs a label.
    const abandoned = await abandonSaved(canonical, "task-a");
    assert.equal(abandoned.event.execution?.runId, runId);
    assert.equal(early.calls.length, 0);
    assert.equal(remote.labels.includes(LABEL), true);
    const before = await savedRecord(canonical, "task-a");
    assert.equal(before.status, "failed");

    // A fresh repair, separately requested, converges from current facts and needs no acknowledgement.
    const tracker = fakeTracker({ labels: [...remote.labels] });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "confirmed");
    assert.deepEqual(tracker.labels, ["bug", "later-added"]);
    assert.deepEqual(operations(tracker), ["read", "remove", "read"]);

    const after = await savedRecord(canonical, "task-a");
    // Lifecycle, outcome and audit facts stay; only bounded activity bookkeeping is added.
    for (const key of ["status", "error", "finishedAt", "failedPhase"])
      assert.deepEqual(after[key], before[key], key);
    assert.deepEqual(abandonEvent(after), abandonEvent(before));
    assert.equal(after.activity?.sync?.source, "repair");
    assert.equal(after.activity?.sync?.status, "confirmed");
    const event = after.events.at(-1);
    assert.ok(event);
    assert.equal(event.type, "activity-repair");
    assert.equal(event.status, "confirmed");
    assert.equal(event.basis, "operator-abandonment");
    assert.equal(event.acknowledgement, undefined);
    assert.equal(await exists(join(canonical, "active-task.lock")), false);
  }));

test("abandoning without a repair leaves the label alone, and a later repair of an already-correct label is a verified no-op", () =>
  withCanonical(async ({ canonical }) => {
    const { tracker: remote } = await crashedRun(canonical);
    const callsBefore = remote.calls.length;
    await abandonSaved(canonical, "task-a");
    assert.equal(remote.labels.includes(LABEL), true);
    assert.equal(remote.calls.length, callsBefore);

    const tracker = fakeTracker({ labels: ["bug"] });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "unchanged");
    assert.deepEqual(operations(tracker), ["read"]);
  }));

test("an already ended record that was also abandoned is repairable without an acknowledgement", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, {
      tracker: stuckTracker([LABEL]),
      unfinished: true,
    });
    await abandonSaved(canonical, "task-a");
    const tracker = fakeTracker({ labels: [LABEL] });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "confirmed");
    const saved = await savedRecord(canonical, "task-a");
    assert.equal(saved.status, "human-review");
    assert.equal(saved.events.at(-1)?.basis, "operator-abandonment");
  }));

// The record's operator abandonment, which each refusal below changes in place; the record must have one.
function abandonment(state: SavedRepairRecord) {
  const event = fields(abandonEvent(state), "the abandonment");
  return {
    event,
    execution: fields(event.execution, "execution"),
    attestation: fields(event.attestation, "attestation"),
  };
}

const evidenceRefusals: Record<string, [(state: SavedRepairRecord) => void]> = {
  "an abandonment of another task": [
    (state) => {
      abandonment(state).execution.taskId = "task-b";
    },
  ],
  "an abandonment of another kind of execution": [
    (state) => {
      abandonment(state).execution.kind = "explore";
    },
  ],
  "an abandonment of another run": [
    (state) => {
      abandonment(state).execution.runId = "run-someone-else";
    },
  ],
  "an abandonment without the stopped-work attestation": [
    (state) => {
      abandonment(state).attestation.stoppedWorkAttested = false;
    },
  ],
  "an abandonment with a blank reason": [
    (state) => {
      abandonment(state).event.reason = "   ";
    },
  ],
  "an abandonment with a blank evidence reference": [
    (state) => {
      abandonment(state).attestation.evidence = " ";
    },
  ],
  "an abandonment with an unreadable time": [
    (state) => {
      abandonment(state).event.at = "yesterday";
    },
  ],
  "an abandonment without any execution identity": [
    (state) => {
      delete abandonment(state).event.execution;
    },
  ],
  "two abandonments": [
    (state) => {
      state.events.push({ ...abandonEvent(state) });
    },
  ],
  "an abandonment that predates the current attempt": [
    (state) => {
      const index = state.events.findIndex(
        (event) => event.type === "operator-abandoned"
      );
      const [event] = state.events.splice(index, 1);
      assert.ok(event);
      const first = state.events.findIndex(
        (item) => item.type === "activity-attempt-started"
      );
      state.events.splice(first, 0, event);
    },
  ],
  "an abandonment of a record that is still running": [
    (state) => {
      state.status = "running";
    },
  ],
};

for (const [name, [change]] of Object.entries(evidenceRefusals)) {
  test(`repair refuses ${name} and changes nothing`, () =>
    withCanonical(async ({ canonical }) => {
      await crashedRun(canonical);
      await abandonSaved(canonical, "task-a");
      await mutate(canonical, "task-a", change);
      const before = await readFile(join(canonical, "task-a.json"), "utf8");
      const tracker = fakeTracker({ labels: [LABEL] });
      await assert.rejects(
        repair(canonical, { tracker }),
        /abandonment evidence|has not ended/
      );
      assert.deepEqual(tracker.calls, []);
      assert.equal(
        await readFile(join(canonical, "task-a.json"), "utf8"),
        before
      );
      assert.equal(await exists(join(canonical, "active-task.lock")), false);
    }));
}

for (const [name, change, pattern] of [
  [
    "an unassociated legacy record",
    (state: Partial<SavedRepairRecord>) => {
      delete state.sourceAssociation;
      delete state.activity;
    },
    /no source association/,
  ],
  [
    "a record whose activity was skipped",
    (state) => {
      state.activity.policy = "skipped";
      state.activity.skipReason = "no-writers";
    },
    /did not report activity/,
  ],
  [
    "a record with an uncorrelated attempt",
    (state) => {
      state.activity.attempt = "someone-else";
    },
    /current attempt/,
  ],
  ["a corrupt record", () => "{ not json", /corrupt or unreadable/],
] satisfies [string, (state: SavedRepairRecord) => unknown, RegExp][]) {
  test(`an abandoned selection that is ${name} still cannot authorize remote mutation`, () =>
    withCanonical(async ({ canonical }) => {
      await crashedRun(canonical);
      await abandonSaved(canonical, "task-a");
      await mutate(canonical, "task-a", change);
      const tracker = fakeTracker({ labels: [LABEL] });
      await assert.rejects(repair(canonical, { tracker }), pattern);
      assert.deepEqual(tracker.calls, []);
    }));
}
