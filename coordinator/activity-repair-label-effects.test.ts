// Explicit repair of a stale activity label for safely ended engine work, at the coordinator command seam: injected
// tracker, temporary directories, real engine executions. Never a model, GitHub or the real home directory.
// This file: label effects, unknown effects and the bounded bookkeeping repair saves.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { saveRecordAtomically } from "./save-record.ts";
import { LABEL } from "./activity-repair-fixtures.mjs";
import {
  endedRun,
  fakeTracker,
  operations,
  savedState,
  stuckTracker,
  withCanonical,
  type SavedRepairRecord,
} from "./activity-repair-typed-fixtures.ts";
import { mutate, repair } from "./activity-repair-fixture-actions.ts";

const stateWithout = (state: SavedRepairRecord) => {
  const { activity, events, ...rest } = state;
  const { sync: _sync, ...activityRest } = activity;
  return {
    rest,
    activityRest,
    events: events.filter((e) => e.type !== "activity-repair"),
  };
};

test("repair changes only bounded activity bookkeeping: outcome, report and history stay", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    const before = await savedState(canonical, "task-a");
    await repair(canonical, { tracker: fakeTracker({ labels: [LABEL] }) });
    const after = await savedState(canonical, "task-a");
    assert.deepEqual(stateWithout(after), stateWithout(before));
    assert.equal(
      after.events.filter((e) => e.type === "activity-repair").length,
      1
    );
    assert.equal(after.activity.sync.status, "confirmed");
  }));

test("a failed remote observation stops with diagnostics and changes no label", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    const tracker = fakeTracker({
      labels: [LABEL],
      hooks: {
        read: async () => {
          throw new Error("rate limited");
        },
      },
    });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "failed");
    assert.match(outcome.detail!, /rate limited/);
    assert.deepEqual(operations(tracker), ["read"]);
    assert.deepEqual(tracker.labels, [LABEL]);
    const saved = await savedState(canonical, "task-a");
    assert.equal(saved.status, "human-review");
    assert.equal(saved.activity.sync.status, "failed");
  }));

test("a failed prerequisite checkpoint skips the mutation", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    const tracker = fakeTracker({ labels: [LABEL] });
    const outcome = await repair(canonical, {
      tracker,
      save: async () => {
        throw new Error("disk full");
      },
    });
    assert.equal(outcome.status, "failed");
    assert.match(outcome.detail!, /nothing was changed/);
    assert.deepEqual(operations(tracker), ["read"]);
    assert.deepEqual(tracker.labels, [LABEL]);
  }));

test("a lost acknowledgement after a successful effect is unknown and never claimed or replayed", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    const tracker = fakeTracker({ labels: [LABEL] });
    let saves = 0;
    const outcome = await repair(canonical, {
      tracker,
      save: async (path, contents) => {
        saves += 1;
        // The pending checkpoint is saved; the confirmation is not.
        if (saves > 1) throw new Error("disk full");
        await saveRecordAtomically(path, contents);
      },
    });
    assert.equal(outcome.status, "unknown");
    assert.deepEqual(tracker.labels, []);
    assert.deepEqual(
      operations(tracker).filter((o) => o === "remove"),
      ["remove"]
    );
    const saved = await savedState(canonical, "task-a");
    assert.equal(saved.activity.sync.status, "pending");
    assert.equal(
      saved.events.some((e) => e.type === "activity-repair"),
      false
    );
  }));

test("an unknown effect is judged only by a fresh observation, never blindly replayed", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    let reads = 0;
    const tracker = fakeTracker({
      labels: [LABEL],
      hooks: {
        read: async (request, labels) => {
          reads += 1;
          if (reads > 1) throw new Error("connection reset");
          return [...labels];
        },
        remove: async (request, labels) => {
          labels.splice(0);
          throw new Error("response lost");
        },
      },
    });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "unknown");
    assert.equal(operations(tracker).filter((o) => o === "remove").length, 1);
    assert.equal(
      (await savedState(canonical, "task-a")).activity.sync.status,
      "unknown"
    );
  }));

test("a fresh reload that fails after an attempted removal reports unknown and stops", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    const tracker = fakeTracker({
      labels: [LABEL],
      hooks: {
        // The removal is lost, so verification fails and a retry must reload local facts first.
        remove: async () => {},
      },
      observe: async (operation) => {
        if (operation === "remove")
          await writeFile(join(canonical, "task-a.json"), "{ not json");
      },
    });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "unknown");
    assert.match(outcome.detail!, /corrupt or unreadable/);
    assert.equal(operations(tracker).filter((o) => o === "remove").length, 1);
  }));

test("a selection that changes between observation and retry stops the repair", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    const tracker = fakeTracker({
      labels: [LABEL],
      hooks: { remove: async () => {} },
      observe: async (operation) => {
        if (operation !== "remove") return;
        await mutate(canonical, "task-a", (state) => {
          state.activity.attempt = "a-newer-attempt";
          state.activity.sync.attempt = "a-newer-attempt";
          state.events.push({
            type: "activity-attempt-started",
            attempt: "a-newer-attempt",
          });
        });
      },
    });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "unknown");
    assert.match(outcome.detail!, /selection of task task-a changed/);
    assert.equal(operations(tracker).filter((o) => o === "remove").length, 1);
  }));

test("a delayed old effect drifts the label; a later fresh repair converges after effects settle", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    const labels = [LABEL, "bug"];
    const tracker = fakeTracker({ labels });
    assert.equal((await repair(canonical, { tracker })).status, "confirmed");
    assert.deepEqual(labels, ["bug"]);
    // An old accepted request lands after the repair finished: temporary drift, no promise of fencing.
    labels.push(LABEL);
    labels.push("added-concurrently");
    const second = await repair(canonical, { tracker });
    assert.equal(second.status, "confirmed");
    assert.deepEqual(labels, ["bug", "added-concurrently"]);
  }));

for (const [name, change] of [
  [
    "another attempt now owns it",
    (state: SavedRepairRecord) => {
      state.activity.attempt = "another-attempt";
    },
  ],
  [
    "it is no longer at an end",
    (state: SavedRepairRecord) => {
      state.status = "running";
    },
  ],
] as const)
  test(`repair makes no label change when, before its first checkpoint, the record changes so that ${name}`, () =>
    withCanonical(async ({ canonical }) => {
      await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
      const tracker = fakeTracker({
        labels: [LABEL],
        observe: async (operation) => {
          if (operation === "read" && !tracker.changed) {
            tracker.changed = true;
            await mutate(canonical, "task-a", change);
          }
        },
      });
      const outcome = await repair(canonical, { tracker });
      assert.equal(outcome.status, "failed");
      assert.match(outcome.detail!, /nothing was changed/);
      assert.equal(operations(tracker).includes("remove"), false);
      assert.deepEqual(tracker.labels, [LABEL]);
    }));
