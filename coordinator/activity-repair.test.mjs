// Explicit repair of a stale activity label for safely ended engine work, at the coordinator command seam: injected
// tracker, temporary directories, real engine executions. Never a model, GitHub or the real home directory.
import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repairActivity } from "./activity-repair.mjs";
import { saveRecordAtomically } from "./save-record.mjs";
import {
  SOURCE,
  fakeTracker,
  operations,
  savedState,
} from "./activity-fixtures.mjs";
import {
  LABEL,
  endedRun,
  recordRunEnd,
  stuckTracker,
  withCanonical,
} from "./activity-repair-fixtures.mjs";
import { createProcessDiagnostics } from "./process-diagnostics.mjs";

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
      signal: tracker.calls[1].signal,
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
]) {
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

const mutate = async (directory, id, change) => {
  const path = join(directory, `${id}.json`);
  const state = JSON.parse(await readFile(path, "utf8"));
  const replaced = change(state);
  await writeFile(
    path,
    typeof replaced === "string" ? replaced : JSON.stringify(replaced ?? state)
  );
};

const selectedRefusals = {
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
    (state) => {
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
    (state) => {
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

const otherRefusals = {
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
    const event = saved.events.at(-1);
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
    assert.equal(saved.activityHistory[0].sync.source, undefined);
  }));

const stateWithout = (state) => {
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
    assert.match(outcome.detail, /rate limited/);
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
    assert.match(outcome.detail, /nothing was changed/);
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
    assert.match(outcome.detail, /corrupt or unreadable/);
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
    assert.match(outcome.detail, /selection of task task-a changed/);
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

for (const [name, change] of [
  [
    "another attempt now owns it",
    (state) => {
      state.activity.attempt = "another-attempt";
    },
  ],
  [
    "it is no longer at an end",
    (state) => {
      state.status = "running";
    },
  ],
])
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
      assert.match(outcome.detail, /nothing was changed/);
      assert.equal(operations(tracker).includes("remove"), false);
      assert.deepEqual(tracker.labels, [LABEL]);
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
