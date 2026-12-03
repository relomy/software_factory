// Explicit repair of a stale activity label for safely ended engine work, at the coordinator command seam: injected
// tracker, temporary directories, real engine executions. Never a model, GitHub or the real home directory.
// This file: refusals of the selection itself, which change nothing.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { LABEL } from "./activity-repair-fixtures.mjs";
import {
  endedRun,
  fakeTracker,
  stuckTracker,
  withCanonical,
  type SavedRepairRecord,
} from "./activity-repair-typed-fixtures.ts";
import { exists, mutate, repair } from "./activity-repair-fixture-actions.ts";

test("an unmanaged selection is refused without consulting or substituting canonical state", () =>
  withCanonical(async ({ canonical, alternate }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    // The alternate directory holds a same-named ended record; it must not be repaired, nor canonical used.
    await endedRun(alternate, { canonicalDirectory: canonical });
    const tracker = fakeTracker({ labels: [LABEL] });
    await assert.rejects(
      repair(canonical, { stateDirectory: alternate, tracker }),
      /not the canonical state directory/
    );
    assert.deepEqual(tracker.calls, []);
    assert.equal(await exists(join(alternate, "active-task.lock")), false);
    await assert.rejects(
      repair(canonical, { stateDirectory: join(alternate, "absent"), tracker }),
      /canonical state directory/
    );
    assert.equal(await exists(join(alternate, "absent")), false);
    assert.deepEqual(tracker.calls, []);
  }));

for (const [name, content] of [
  ["held", () => JSON.stringify({ taskId: "other", pid: 1, token: "t" })],
  ["malformed", () => "{ not json"],
] as const) {
  test(`a ${name} lease refuses promptly through the existing semantics and is never cleared`, () =>
    withCanonical(async ({ canonical }) => {
      await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
      const lock = join(canonical, "active-task.lock");
      await writeFile(lock, content());
      const tracker = fakeTracker({ labels: [LABEL] });
      await assert.rejects(
        repair(canonical, { tracker }),
        /single-active-task lease/
      );
      assert.equal(await readFile(lock, "utf8"), content());
      assert.deepEqual(tracker.calls, []);
    }));
}

const selectedRefusals: Record<
  string,
  [(state: SavedRepairRecord) => unknown, RegExp]
> = {
  "a running execution": [
    (state) => ({ ...state, status: "running" }),
    /has not ended/,
  ],
  "an unrecognized status": [
    (state) => ({ ...state, status: "paused" }),
    /has not ended/,
  ],
  "an Explore record with final-end evidence but no source association": [
    (state) => ({
      taskId: state.taskId,
      kind: "explore",
      terminationReason: "normal",
      finalEndedAt: "2026-11-15T00:00:00.000Z",
    }),
    /no source association/,
  ],
  "an Explore record without trustworthy final-end evidence": [
    (state) => ({
      taskId: state.taskId,
      kind: "explore",
      terminationReason: null,
    }),
    /Explore record without trustworthy final-end evidence/,
  ],
  "an abandonment event that carries no execution evidence (valid abandonments are in activity-abandonment.test.mjs)":
    [
      (state) => ({
        ...state,
        events: [
          ...state.events,
          { type: "operator-abandoned", at: "2026-11-15T00:00:00.000Z" },
        ],
      }),
      /abandonment evidence that cannot be trusted/,
    ],
  "an unassociated legacy record": [
    (state: Partial<SavedRepairRecord>) => {
      delete state.sourceAssociation;
      delete state.activity;
      return state;
    },
    /no source association/,
  ],
  "a malformed source association": [
    (state) => ({
      ...state,
      sourceAssociation: { repo: "not a repo", issue: 7 },
    }),
    /source association/,
  ],
  "a source association with an extra key": [
    (state) => ({
      ...state,
      sourceAssociation: { ...state.sourceAssociation, extra: 1 },
    }),
    /source association/,
  ],
  "an execution whose activity was skipped": [
    (state) => ({
      ...state,
      activity: {
        ...state.activity,
        policy: "skipped",
        skipReason: "no-writers",
      },
    }),
    /did not report activity \(skipped: no-writers\)/,
  ],
  "an associated record with no activity attempt": [
    (state: Partial<SavedRepairRecord>) => {
      delete state.activity;
      return state;
    },
    /no activity attempt/,
  ],
  // The diagnostic agrees with the activity attempt, so only the saved attempt events can disagree.
  "an attempt that does not correlate with the saved attempt events": [
    (state) => ({
      ...state,
      activity: {
        ...state.activity,
        attempt: "someone-else",
        sync: { ...state.activity.sync, attempt: "someone-else" },
      },
    }),
    /current attempt/,
  ],
  "a diagnostic from another attempt": [
    (state) => ({
      ...state,
      activity: {
        ...state.activity,
        sync: { ...state.activity.sync, attempt: "old" },
      },
    }),
    /current attempt/,
  ],
  "a corrupt record": [() => "{ not json", /corrupt or unreadable/],
  "a record whose identity does not match its file": [
    (state) => ({ ...state, taskId: "task-b" }),
    /identity/,
  ],
  "a record of an unsupported kind": [
    (state) => ({ ...state, kind: "mystery" }),
    /unsupported kind/,
  ],
};

for (const [name, [change, pattern]] of Object.entries(selectedRefusals)) {
  test(`repair refuses ${name} and changes nothing`, () =>
    withCanonical(async ({ canonical }) => {
      await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
      await mutate(canonical, "task-a", change);
      const before = await readFile(join(canonical, "task-a.json"), "utf8");
      const tracker = fakeTracker({ labels: [LABEL] });
      await assert.rejects(repair(canonical, { tracker }), pattern);
      assert.deepEqual(tracker.calls, []);
      assert.equal(
        await readFile(join(canonical, "task-a.json"), "utf8"),
        before
      );
      assert.equal(await exists(join(canonical, "active-task.lock")), false);
    }));
}

test("repair refuses a task with no saved record", () =>
  withCanonical(async ({ canonical }) => {
    const tracker = fakeTracker({ labels: [LABEL] });
    await assert.rejects(
      repair(canonical, { tracker }),
      /No saved state record/
    );
    assert.deepEqual(tracker.calls, []);
  }));

for (const length of [2000, 2001])
  test(`an acknowledgement of ${length} characters is ${length > 2000 ? "refused" : "accepted"}`, () =>
    withCanonical(async ({ canonical }) => {
      await endedRun(canonical, {
        tracker: stuckTracker([LABEL]),
        unfinished: true,
      });
      const tracker = fakeTracker({ labels: [LABEL] });
      const attempt = repair(canonical, {
        tracker,
        acknowledgeUncertainty: "x".repeat(length),
      });
      if (length > 2000) {
        await assert.rejects(attempt, /at most 2000 characters/);
        assert.deepEqual(tracker.calls, []);
      } else {
        assert.equal((await attempt).status, "confirmed");
      }
    }));

test("facts that stop being safe before any label change refuse the repair rather than report an unknown effect", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    const tracker = fakeTracker({ labels: [LABEL] });
    await assert.rejects(
      repair(canonical, {
        // The record is damaged after the repair was selected and before the first fresh reload.
        createTracker: async () => {
          await writeFile(join(canonical, "task-a.json"), "{ not json");
          return tracker;
        },
      }),
      /corrupt or unreadable/
    );
    assert.deepEqual(tracker.calls, []);
  }));

test("no tracker for the source refuses the repair without changing anything", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    const before = await readFile(join(canonical, "task-a.json"), "utf8");
    await assert.rejects(
      repair(canonical, { createTracker: async () => undefined }),
      /no tracker available/
    );
    assert.equal(
      await readFile(join(canonical, "task-a.json"), "utf8"),
      before
    );
  }));
