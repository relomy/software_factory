// Explicit repair of a stale activity label for safely ended engine work, at the coordinator command seam: injected
// tracker, temporary directories, real engine executions. Never a model, GitHub or the real home directory.
// This file: the happy paths and canonical aliases.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { SOURCE } from "./activity-fixtures.mjs";
import { LABEL } from "./activity-repair-fixtures.mjs";
import {
  endedRun,
  fakeTracker,
  operations,
  savedState,
  stuckTracker,
  withCanonical,
} from "./activity-repair-typed-fixtures.ts";
import { exists, repair } from "./activity-repair-fixture-actions.ts";

test("a safely ended execution's stale label is removed once, preserving unrelated labels", () =>
  withCanonical(async ({ canonical }) => {
    const stuck = stuckTracker(["bug", LABEL, "later-added"]);
    await endedRun(canonical, { tracker: stuck });
    assert.equal(stuck.labels.includes(LABEL), true);

    const tracker = fakeTracker({ labels: [...stuck.labels] });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "confirmed");
    assert.deepEqual(tracker.labels, ["bug", "later-added"]);
    assert.deepEqual(operations(tracker), ["read", "remove", "read"]);
    assert.deepEqual(tracker.calls[1], {
      operation: "remove",
      repo: SOURCE.repo,
      issue: SOURCE.issue,
      label: LABEL,
      signal: tracker.calls[1]!.signal,
    });
    const saved = await savedState(canonical, "task-a");
    assert.equal(saved.status, "human-review");
    assert.equal(saved.activity.sync.status, "confirmed");
    assert.equal(saved.activity.sync.operation, "remove");
    assert.equal(saved.activity.sync.source, "repair");
    assert.equal(await exists(join(canonical, "active-task.lock")), false);
  }));

test("physical canonical aliases are accepted and an already-correct label is a verified no-op", () =>
  withCanonical(async ({ canonical, aliases }) => {
    await endedRun(canonical, { tracker: stuckTracker(["bug"]) });
    for (const alias of aliases) {
      const tracker = fakeTracker({ labels: ["bug"] });
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const outcome = await repair(canonical, {
        stateDirectory: alias,
        tracker,
      });
      assert.equal(outcome.status, "unchanged");
      assert.deepEqual(operations(tracker), ["read"]);
    }
    assert.equal(await exists(join(canonical, "active-task.lock")), false);
  }));

test("manual repair projects a stopped publication to needs-attention and preserves unrelated labels", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    const state = await savedState(canonical, "task-a");
    state.publicationNeedsAttention = true;
    await writeFile(join(canonical, "task-a.json"), JSON.stringify(state));
    const tracker = fakeTracker({ labels: [LABEL, "bug"] });
    assert.equal((await repair(canonical, { tracker })).status, "confirmed");
    assert.deepEqual(tracker.labels, ["bug", "agent:needs-attention"]);
    assert.equal((await repair(canonical, { tracker })).status, "unchanged");

    await endedRun(canonical, { id: "task-b", tracker: stuckTracker([]) });
    await assert.rejects(
      repair(canonical, { tracker }),
      /newer activity attempt/
    );
    assert.deepEqual(tracker.labels, ["bug", "agent:needs-attention"]);
  }));
