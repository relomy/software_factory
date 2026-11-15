import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";
import {
  SOURCE,
  coordinatorIdentity,
  fakeTracker,
  scenario,
  taskNamed,
} from "./activity-fixtures.mjs";

async function withState(body) {
  const root = await mkdtemp(join(tmpdir(), "factory-admission-"));
  const state = join(root, "state");
  await mkdir(state);
  try {
    await body({ root, state });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const seed = (state, name, record) =>
  writeFile(
    join(state, `${name}.json`),
    typeof record === "string" ? record : JSON.stringify(record)
  );

const engineRecord = (taskId, status, extra = {}) => ({
  taskId,
  status,
  history: [],
  events: [],
  ...extra,
});

async function attempt(state, { canonical = state, id = "new-task" } = {}) {
  const tracker = fakeTracker();
  const phases = [];
  const result = await runTask(
    taskNamed(id),
    {
      run: (phase, context) => {
        phases.push(phase);
        return scenario("human-review").run(phase, context);
      },
    },
    state,
    {
      coordinatorIdentity,
      activity: {
        source: SOURCE,
        createTracker: () => tracker,
        canonicalDirectory: canonical,
        warn: () => {},
      },
    }
  ).catch((error) => ({ error }));
  return { result, tracker, phases };
}

const refusals = {
  "an unresolved running engine record": [
    "older",
    engineRecord("older", "running", { sourceAssociation: SOURCE }),
    /unresolved running execution/,
  ],
  "an unresolved unassociated legacy record": [
    "legacy",
    engineRecord("legacy", "running"),
    /legacy, no source association/,
  ],
  "an unrecognized status": [
    "odd",
    engineRecord("odd", "paused"),
    /unrecognized status/,
  ],
  "a corrupt record": ["broken", "{ not json", /corrupt or unreadable/],
  "a record whose identity does not match its file": [
    "mismatch",
    engineRecord("somebody-else", "failed"),
    /does not match its filename/,
  ],
  "an Explore record without final-end evidence": [
    "explore-1",
    {
      taskId: "explore-1",
      kind: "explore",
      terminationReason: "normal",
      history: [],
    },
    /without trustworthy final-end evidence/,
  ],
  "a running Explore record": [
    "explore-2",
    {
      taskId: "explore-2",
      kind: "explore",
      terminationReason: null,
      finalEndedAt: "2026-11-15T00:00:00.000Z",
    },
    /without trustworthy final-end evidence/,
  ],
};

for (const [name, [file, record, pattern]] of Object.entries(refusals)) {
  test(`a managed run is refused before anything is saved or accepted when the canonical directory holds ${name}`, () =>
    withState(async ({ state }) => {
      await seed(state, file, record);
      const { result, tracker, phases } = await attempt(state);
      assert.match(String(result.error), pattern);
      assert.deepEqual(phases, []);
      assert.deepEqual(tracker.calls, []);
      assert.equal((await readdir(state)).includes("new-task.json"), false);
      // The refusal still released the lease.
      assert.equal((await readdir(state)).includes("active-task.lock"), false);
    }));
}

test("a manually cleared stale lock does not resolve a saved running record", () =>
  withState(async ({ state }) => {
    await seed(state, "crashed", engineRecord("crashed", "running"));
    // No active-task.lock exists: it was cleared by hand.
    const { result } = await attempt(state);
    assert.match(String(result.error), /unresolved running execution/);
  }));

test("saved terminal outcomes and final-ended Explore records do not block admission", () =>
  withState(async ({ state }) => {
    for (const status of [
      "failed",
      "checks-failed",
      "needs-human",
      "human-review",
      "triage",
      "readiness-complete",
    ])
      await seed(
        state,
        `done-${status}`,
        engineRecord(`done-${status}`, status)
      );
    await seed(state, "explore-ok", {
      taskId: "explore-ok",
      kind: "explore",
      terminationReason: "normal",
      finalEndedAt: "2026-11-15T00:00:00.000Z",
    });
    await seed(state, "notes", { unrelated: true });
    const { result, tracker } = await attempt(state);
    assert.equal(result.status, "human-review");
    assert.equal(tracker.calls.length > 0, true);
  }));

test("an alternate directory never inspects records and runs normally despite unresolved work", () =>
  withState(async ({ root, state }) => {
    await seed(state, "crashed", engineRecord("crashed", "running"));
    const { result, tracker } = await attempt(state, {
      canonical: join(root, "canonical"),
    });
    assert.equal(result.status, "human-review");
    assert.deepEqual(tracker.calls, []);
  }));

test("unmanaged skips (no association, no-writers) are not subject to admission", () =>
  withState(async ({ state }) => {
    await seed(state, "crashed", engineRecord("crashed", "running"));
    const result = await runTask(
      taskNamed("new-task"),
      scenario("human-review"),
      state,
      {
        coordinatorIdentity,
        activity: {
          skipReason: "missing-association",
          canonicalDirectory: state,
          warn: () => {},
        },
      }
    );
    assert.equal(result.status, "human-review");
  }));

test("the selected task's own record is left to its existing recovery guards, other unresolved records still block", () =>
  withState(async ({ state }) => {
    await seed(state, "selected", engineRecord("selected", "running"));
    const own = await attempt(state, { id: "selected" });
    // Not an admission refusal: the engine's own guard speaks.
    assert.doesNotMatch(String(own.result.error), /Managed activity refused/);
    assert.match(
      String(own.result.error),
      /already has a state record|--resume-checks/
    );

    await seed(state, "other", engineRecord("other", "running"));
    const blocked = await attempt(state, { id: "selected" });
    assert.match(String(blocked.result.error), /Managed activity refused/);
  }));
