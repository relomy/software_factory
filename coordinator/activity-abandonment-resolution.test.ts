// Activity repair after an explicit operator abandonment of an engine execution, at the coordinator command seam:
// real engine executions, the production `abandon` and `repair-activity` code, temporary directories and an injected
// label tracker. Never a model, GitHub or the real home directory.
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  SOURCE,
  coordinatorIdentity,
  scenario,
  taskNamed,
} from "./activity-fixtures.mjs";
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
import { fields } from "./shape-parsers.ts";
// After an operator abandonment: other unresolved records and leases, resumes and new work, drift, failed saves
// and re-validation during the repair. Shared actions: `activity-repair-fixture-actions.ts`.
import {
  abandonEvent,
  mutate,
  repair,
} from "./activity-repair-fixture-actions.ts";

test("another unresolved record still blocks the repair of an abandoned one, and abandoning one record preserves the others", () =>
  withCanonical(async ({ canonical }) => {
    // Two crashes can only coexist as saved files: the second would have been refused admission live.
    const crashed = await crashedRun(canonical, { id: "task-b" });
    const saved = fields(crashed.saved, "the crashed record");
    await writeFile(
      join(canonical, "task-a.json"),
      JSON.stringify({ ...saved, taskId: "task-a" })
    );
    const otherBefore = await readFile(join(canonical, "task-b.json"), "utf8");
    await abandonSaved(canonical, "task-a");
    assert.equal(
      await readFile(join(canonical, "task-b.json"), "utf8"),
      otherBefore
    );

    const tracker = fakeTracker({ labels: [LABEL] });
    await assert.rejects(
      repair(canonical, { tracker }),
      /task-b.json is an unresolved running execution/
    );
    assert.deepEqual(tracker.calls, []);

    // Resolving B explicitly (a lease-less record, abandoned) lets A's repair converge.
    await abandonSaved(canonical, "task-b");
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "confirmed");
    assert.equal(tracker.labels.includes(LABEL), false);
  }));

test("old abandoned A cannot remove activity for newer B: B's lease, B's unresolved record and B's safe end all stay correct", () =>
  withCanonical(async ({ canonical }) => {
    await crashedRun(canonical, { id: "task-a" });
    await abandonSaved(canonical, "task-a");
    const tracker = fakeTracker({ labels: [LABEL] });

    const lock = join(canonical, "active-task.lock");
    await writeFile(
      lock,
      JSON.stringify({ taskId: "task-b", pid: 1, token: "t" })
    );
    await assert.rejects(
      repair(canonical, { tracker }),
      /single-active-task lease/
    );
    assert.deepEqual(tracker.calls, []);
    await rm(lock);

    // B crashed and its lease was cleared by hand: B's saved running record blocks A's repair.
    await crashedRun(canonical, { id: "task-b" });
    await assert.rejects(
      repair(canonical, { tracker }),
      /task-b.json is an unresolved running execution/
    );
    assert.deepEqual(tracker.calls, []);
  }));

test("an abandoned execution is never resumed: both resume paths refuse, and new work needs a new identity", () =>
  withCanonical(async ({ canonical }) => {
    await crashedRun(canonical, { id: "task-a" });
    await abandonSaved(canonical, "task-a");
    const before = await readFile(join(canonical, "task-a.json"), "utf8");
    for (const options of [{ resumeChecks: true }]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        runTask(taskNamed("task-a"), scenario("human-review"), canonical, {
          coordinatorIdentity,
          ...options,
          activity: {
            source: SOURCE,
            createTracker: () => fakeTracker(),
            canonicalDirectory: canonical,
            warn: () => {},
          },
        }),
        /abandoned by the operator/
      );
    }
    assert.equal(
      await readFile(join(canonical, "task-a.json"), "utf8"),
      before
    );

    // New managed work under a new identity is admitted: the abandoned record is resolved.
    const tracker = fakeTracker({ labels: ["bug", LABEL] });
    const result = await runTask(
      taskNamed("task-new"),
      scenario("human-review"),
      canonical,
      {
        coordinatorIdentity,
        activity: {
          source: SOURCE,
          createTracker: () => tracker,
          canonicalDirectory: canonical,
          warn: () => {},
        },
      }
    );
    assert.equal(result.status, "human-review");
    assert.equal(tracker.labels.includes(LABEL), false);
    assert.equal(
      (await savedRecord(canonical, "task-a")).events.at(-1)?.type,
      "operator-abandoned"
    );
  }));

test("a supported resume of a non-abandoned execution remains a valid alternative: after it ends safely repair needs no abandonment", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, {
      scenarioName: "checks-failed",
      tracker: stuckTracker([LABEL]),
    });
    await endedRun(canonical, {
      scenarioName: "human-review",
      resumeChecks: true,
      tracker: stuckTracker([LABEL]),
    });
    const tracker = fakeTracker({ labels: [LABEL] });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "confirmed");
    const saved = await savedRecord(canonical, "task-a");
    assert.equal(abandonEvent(saved), undefined);
    assert.equal(saved.events.at(-1)?.basis, undefined);
  }));

test("a delayed old effect drifts the label after an abandonment repair; a later fresh repair converges", () =>
  withCanonical(async ({ canonical }) => {
    await crashedRun(canonical);
    await abandonSaved(canonical, "task-a");
    const labels = [LABEL, "bug"];
    const tracker = fakeTracker({ labels });
    assert.equal((await repair(canonical, { tracker })).status, "confirmed");
    // An old accepted add lands after the repair: temporary drift, never claimed fenced.
    labels.push(LABEL);
    const second = await repair(canonical, { tracker });
    assert.equal(second.status, "confirmed");
    assert.deepEqual(labels, ["bug"]);
    const saved = await savedRecord(canonical, "task-a");
    assert.equal(
      saved.events.filter((event) => event.type === "activity-repair").length,
      2
    );
  }));

test("failed saves and lost acknowledgements after abandonment stay bounded and explicit", () =>
  withCanonical(async ({ canonical }) => {
    await crashedRun(canonical);
    await abandonSaved(canonical, "task-a");
    const tracker = fakeTracker({ labels: [LABEL] });
    const outcome = await repair(canonical, {
      tracker,
      save: async () => {
        throw new Error("disk full");
      },
    });
    assert.equal(outcome.status, "failed");
    assert.ok(outcome.detail !== undefined);
    assert.match(outcome.detail, /nothing was changed/);
    assert.deepEqual(operations(tracker), ["read"]);
    assert.deepEqual(tracker.labels, [LABEL]);
  }));

test("the abandonment is re-validated on every fresh reload: a record that loses it during the repair stops", () =>
  withCanonical(async ({ canonical }) => {
    await crashedRun(canonical);
    await abandonSaved(canonical, "task-a");
    const tracker = fakeTracker({
      labels: [LABEL],
      hooks: { remove: async () => {} },
      observe: async (operation) => {
        if (operation !== "remove") return;
        await mutate(canonical, "task-a", (state) => {
          state.events = state.events.filter(
            (event) => event.type !== "operator-abandoned"
          );
        });
      },
    });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "unknown");
    assert.ok(outcome.detail !== undefined);
    assert.match(outcome.detail, /no correlated record that the process ended/);
    assert.equal(operations(tracker).filter((o) => o === "remove").length, 1);
  }));
