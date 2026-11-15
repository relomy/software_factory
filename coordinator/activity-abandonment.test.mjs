// Activity repair after an explicit operator abandonment of an engine execution, at the coordinator command seam:
// real engine executions, the production `abandon` and `repair-activity` code, temporary directories and an injected
// label tracker. Never a model, GitHub or the real home directory.
import assert from "node:assert/strict";
import { access, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repairActivity } from "./activity-repair.mjs";
import { runTask } from "./engine.mjs";
import {
  SOURCE,
  coordinatorIdentity,
  fakeTracker,
  operations,
  savedState,
  scenario,
  taskNamed,
} from "./activity-fixtures.mjs";
import {
  LABEL,
  abandonSaved,
  crashedRun,
  endedRun,
  stuckTracker,
  withCanonical,
} from "./activity-repair-fixtures.mjs";

const repair = (canonical, overrides = {}) =>
  repairActivity({
    stateDirectory: canonical,
    canonicalDirectory: canonical,
    taskId: "task-a",
    createTracker: () => overrides.tracker,
    ...overrides,
  });

const exists = (path) =>
  access(path).then(
    () => true,
    () => false
  );

const mutate = async (directory, id, change) => {
  const path = join(directory, `${id}.json`);
  const state = JSON.parse(await readFile(path, "utf8"));
  const replaced = change(state);
  await writeFile(
    path,
    typeof replaced === "string" ? replaced : JSON.stringify(replaced ?? state)
  );
};

const abandonEvent = (state) =>
  state.events.find((event) => event.type === "operator-abandoned");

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
    assert.equal(abandoned.event.execution.runId, runId);
    assert.equal(early.calls.length, 0);
    assert.equal(remote.labels.includes(LABEL), true);
    const before = await savedState(canonical, "task-a");
    assert.equal(before.status, "failed");

    // A fresh repair, separately requested, converges from current facts and needs no acknowledgement.
    const tracker = fakeTracker({ labels: [...remote.labels] });
    const outcome = await repair(canonical, { tracker });
    assert.equal(outcome.status, "confirmed");
    assert.deepEqual(tracker.labels, ["bug", "later-added"]);
    assert.deepEqual(operations(tracker), ["read", "remove", "read"]);

    const after = await savedState(canonical, "task-a");
    // Lifecycle, outcome and audit facts stay; only bounded activity bookkeeping is added.
    for (const key of ["status", "error", "finishedAt", "failedPhase"])
      assert.deepEqual(after[key], before[key], key);
    assert.deepEqual(abandonEvent(after), abandonEvent(before));
    assert.equal(after.activity.sync.source, "repair");
    assert.equal(after.activity.sync.status, "confirmed");
    const event = after.events.at(-1);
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
    const saved = await savedState(canonical, "task-a");
    assert.equal(saved.status, "human-review");
    assert.equal(saved.events.at(-1).basis, "operator-abandonment");
  }));

const evidenceRefusals = {
  "an abandonment of another task": [
    (state) => {
      abandonEvent(state).execution.taskId = "task-b";
    },
  ],
  "an abandonment of another kind of execution": [
    (state) => {
      abandonEvent(state).execution.kind = "explore";
    },
  ],
  "an abandonment of another run": [
    (state) => {
      abandonEvent(state).execution.runId = "run-someone-else";
    },
  ],
  "an abandonment without the stopped-work attestation": [
    (state) => {
      abandonEvent(state).attestation.stoppedWorkAttested = false;
    },
  ],
  "an abandonment without an evidence reference": [
    (state) => {
      delete abandonEvent(state).attestation.evidence;
    },
  ],
  "an abandonment with a blank reason": [
    (state) => {
      abandonEvent(state).reason = "   ";
    },
  ],
  "an abandonment with a blank evidence reference": [
    (state) => {
      abandonEvent(state).attestation.evidence = " ";
    },
  ],
  "an abandonment with an unreadable time": [
    (state) => {
      abandonEvent(state).at = "yesterday";
    },
  ],
  "an abandonment without any execution identity": [
    (state) => {
      delete abandonEvent(state).execution;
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
    (state) => {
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
]) {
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

test("another unresolved record still blocks the repair of an abandoned one, and abandoning one record preserves the others", () =>
  withCanonical(async ({ canonical }) => {
    // Two crashes can only coexist as saved files: the second would have been refused admission live.
    const { saved } = await crashedRun(canonical, { id: "task-b" });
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
    for (const options of [{ resumeChecks: true }, { retrySetup: true }]) {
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
      (await savedState(canonical, "task-a")).events.at(-1).type,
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
    const saved = await savedState(canonical, "task-a");
    assert.equal(abandonEvent(saved), undefined);
    assert.equal(saved.events.at(-1).basis, undefined);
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
    const saved = await savedState(canonical, "task-a");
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
    assert.match(outcome.detail, /no correlated record that the process ended/);
    assert.equal(operations(tracker).filter((o) => o === "remove").length, 1);
  }));
