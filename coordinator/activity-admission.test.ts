// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { listLeases } from "./lease.ts";
import {
  SOURCE,
  coordinatorIdentity,
  fakeTracker,
  scenario,
  taskNamed,
} from "./activity-fixtures.ts";

interface StateDirs {
  root: string;
  state: string;
}

async function withState(body: (dirs: StateDirs) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "factory-admission-"));
  const state = join(root, "state");
  await mkdir(state);
  try {
    await body({ root, state });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const seed = (state: string, name: string, record: unknown) =>
  writeFile(
    join(state, `${name}.json`),
    typeof record === "string" ? record : JSON.stringify(record),
  );

const engineRecord = (
  taskId: string,
  status: string,
  extra: Record<string, unknown> = {},
) => ({
  taskId,
  status,
  history: [],
  events: [],
  ...extra,
});

interface Outcome {
  status?: unknown;
  error?: unknown;
}

async function attempt(
  state: string,
  {
    canonical = state,
    id = "new-task",
  }: { canonical?: string; id?: string } = {},
) {
  const tracker = fakeTracker();
  const phases: string[] = [];
  const result: Outcome = await runTask(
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
    },
  ).catch((error: unknown) => ({ error }));
  return { result, tracker, phases };
}

const refusals: Record<string, [string, unknown, RegExp]> = {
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
      assert.deepEqual(await listLeases(state), []);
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
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await seed(
        state,
        `done-${status}`,
        engineRecord(`done-${status}`, status),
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
          createTracker: () => fakeTracker(),
          canonicalDirectory: state,
          warn: () => {},
        },
      },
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
      /already has a state record|--resume-checks/,
    );

    await seed(state, "other", engineRecord("other", "running"));
    const blocked = await attempt(state, { id: "selected" });
    assert.match(String(blocked.result.error), /Managed activity refused/);
  }));

const readinessSideFiles = (task: string) => ({
  [`publication-${task}-readiness-1.json`]: {
    taskId: task,
    identity: `${task}/readiness-1`,
    repository: "o/r",
    issueNumber: 9,
    status: "published",
    comment: { id: "100", bodyDigest: "0".repeat(64) },
  },
  [`answer-${task}-comment-201.json`]: {
    taskId: task,
    repository: "o/r",
    issueNumber: 9,
    commentId: "201",
    digest: "1".repeat(64),
    body: "the answer",
    question: { commentId: "100", identity: `${task}/readiness-1` },
    pinnedAt: "2026-11-15T00:00:00.000Z",
    revisions: [],
  },
  [`answer-lineage-${task}.json`]: { rootTaskId: task, runs: [] },
});

test("readiness publication and answer-pin side files carrying a parent's taskId do not block managed admission", () =>
  withState(async ({ state }) => {
    await seed(state, "parent", engineRecord("parent", "needs-human"));
    for (const [name, record] of Object.entries(readinessSideFiles("parent")))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(join(state, name), JSON.stringify(record));
    const { result, tracker } = await attempt(state);
    assert.equal(result.status, "human-review");
    assert.equal(tracker.calls.length > 0, true);
  }));

test("a readiness answer child's own record is an execution record and still blocks while unresolved", () =>
  withState(async ({ state }) => {
    await seed(
      state,
      "answer-0123456789ab",
      engineRecord("answer-0123456789ab", "running", {
        sourceAssociation: SOURCE,
      }),
    );
    const { result } = await attempt(state);
    assert.match(String(result.error), /unresolved running execution/);
  }));

const executionShapedForeign: Record<string, [string, unknown]> = {
  "an engine record that borrows a side-file name": [
    "answer-parent-comment-9",
    engineRecord("parent", "running"),
  ],
  "an Explore record that borrows a side-file name": [
    "publication-parent-readiness-1",
    { taskId: "parent", kind: "explore", terminationReason: null },
  ],
};

for (const [name, [file, record]] of Object.entries(executionShapedForeign))
  test(`${name} is still refused, because it is execution-shaped with a mismatched identity`, () =>
    withState(async ({ state }) => {
      await seed(state, file, record);
      const { result } = await attempt(state);
      assert.match(String(result.error), /does not match its filename/);
    }));

// Legacy readiness side files are skipped even when damaged; execution records still count.
for (const [name, contents] of [
  ["corrupt", "{ broken"],
  ["a JSON array", "[]"],
  ["a JSON string", '"text"'],
])
  test(`a readiness publication or answer side file that is ${name} does not block managed admission`, () =>
    withState(async ({ state }) => {
      await seed(state, "publication-parent-readiness-1", contents);
      await seed(state, "answer-parent-0123456789abcdef01234567", contents);
      await seed(state, "answer-lineage-parent", contents);
      const { result } = await attempt(state);
      assert.equal(result.status, "human-review");
    }));

test("a corrupt record that is not a readiness artifact is still refused", () =>
  withState(async ({ state }) => {
    await seed(state, "notes", "{ broken");
    const { result } = await attempt(state);
    assert.match(String(result.error), /corrupt or unreadable/);
  }));
