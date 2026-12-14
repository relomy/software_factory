// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { outcomeOf, scenario } from "./activity-fixtures.ts";
import { fakeTracker, operations } from "./activity-typed-fixtures.ts";
import { labelChange, savedRecord } from "./activity-record-fixtures.ts";
import type { ActivityRecord } from "./activity-record-fixtures.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { asRecord } from "./sandcastle-runner-fakes.ts";
// Activity effects that arrive late or against a changed record: the budget, delayed completions, failed terminal
// saves and runner closes, the writer identity's timing, and the saved record reloaded before every observation.
// Shared fixture: `activity-failure-fixture.ts`.
import {
  LABEL,
  never,
  request,
  runWith,
  withDirectories,
} from "./activity-failure-fixture.ts";

test("the budget cancels the transport through its signal and records an unknown effect", (t) =>
  withDirectories(async ({ state }) => {
    const BUDGET_MS = 50;
    // The budget timer starts before the tracker is built, the facts are loaded and the attempt is saved (file I/O). A
    // real timer can fire before `add` runs, so the test fires the budget itself, from inside `add`.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let seen: AbortSignal | undefined;
    let abortedOnArrival: boolean | undefined;
    const diagnostics: (string | undefined)[] = [];
    const tracker = fakeTracker({
      hooks: {
        add: (call) => {
          seen = labelChange(call).signal;
          abortedOnArrival = seen.aborted;
          t.mock.timers.tick(BUDGET_MS);
          return never();
        },
      },
    });
    const { activity } = request(state, tracker, {
      budgetMs: BUDGET_MS,
      bookkeeping: async (diagnostic, save) => {
        diagnostics.push(diagnostic.status);
        return save();
      },
    });
    await runWith(state, { activity });
    assert.equal(abortedOnArrival, false);
    assert.equal(seen?.aborted, true);
    assert.deepEqual(diagnostics.slice(0, 2), ["pending", "unknown"]);
  }));

test("a delayed local completion never mutates the saved record after the run", () =>
  withDirectories(async ({ state }) => {
    let finish: ((value?: unknown) => void) | undefined;
    const late = new Promise((resolve) => {
      finish = resolve;
    });
    const tracker = fakeTracker({
      hooks: {
        add: async (call, labels) => {
          await late;
          labels.push(labelChange(call).label);
        },
      },
    });
    const { activity } = request(state, tracker, { budgetMs: 30 });
    await runWith(state, { activity });
    const before = await readFile(join(state, "activity-task.json"), "utf8");
    assert.ok(finish);
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      await readFile(join(state, "activity-task.json"), "utf8"),
      before,
    );
  }));

test("no removal follows when the authoritative terminal save failed", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker();
    const { activity } = request(state, tracker);
    const inner = scenario("human-review");
    const runner = {
      run: async (phase: string, context: PhaseContext) => {
        // The state directory becomes unwritable before the outcome can be saved.
        if (phase === "review") await chmod(state, 0o500);
        return inner.run(phase, context);
      },
    };
    const result = await runWith(state, { activity }, runner);
    await chmod(state, 0o700);
    assert.notEqual(result.error, undefined);
    assert.equal(operations(tracker).includes("remove"), false);
    assert.equal(tracker.labels.includes(LABEL), true);
    assert.equal((await savedRecord(state, "activity-task")).status, "running");
  }));

test("a runner close failure is preserved, and the label still ends from the saved outcome", () =>
  withDirectories(async ({ root, state }) => {
    const tracker = fakeTracker();
    const { activity } = request(state, tracker);
    const make = () => ({
      ...scenario("human-review"),
      close: async () => {
        throw new Error("close exploded");
      },
    });
    const result = await runWith(state, { activity }, make());
    const controlResult = await runWith(join(root, "control"), {}, make());
    assert.match(String(result.error), /close exploded/);
    assert.match(String(controlResult.error), /close exploded/);
    assert.equal(tracker.labels.includes(LABEL), false);
    assert.deepEqual(
      outcomeOf(await savedRecord(state, "activity-task")),
      outcomeOf(await savedRecord(join(root, "control"), "activity-task")),
    );
  }));

test("a tracker built after the budget never saves its writer identity into the finished run", () =>
  withDirectories(async ({ state }) => {
    let finish: ((value?: unknown) => void) | undefined;
    const late = new Promise((resolve) => {
      finish = resolve;
    });
    const { activity } = request(state, fakeTracker(), {
      budgetMs: 30,
      createTracker: async () => {
        await late;
        return {
          tracker: fakeTracker(),
          identity: { mode: "gh-fallback", login: "late" },
        };
      },
    });
    await runWith(state, { activity });
    const before = await readFile(join(state, "activity-task.json"), "utf8");
    assert.ok(finish);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = await readFile(join(state, "activity-task.json"), "utf8");
    assert.equal(after, before);
    assert.equal(asRecord(JSON.parse(after)).writerIdentity, undefined);
  }));

test("a tracker built in time has its writer identity saved with the first recorded attempt, before any label change", () =>
  withDirectories(async ({ state }) => {
    const identity = { mode: "gh-fallback", login: "operator" };
    let atAdd;
    const tracker = fakeTracker({
      observe: async (operation) => {
        if (operation === "add")
          atAdd = (await savedRecord(state, "activity-task")).writerIdentity;
      },
    });
    const { activity } = request(state, tracker, {
      createTracker: async () => ({ tracker, identity }),
    });
    await runWith(state, { activity });
    assert.deepEqual(atAdd, identity);
    assert.deepEqual(
      (await savedRecord(state, "activity-task")).writerIdentity,
      identity,
    );
  }));

test("a diagnostic whose save failed is never left in memory where the terminal save would make it a claim", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker();
    const { activity } = request(state, tracker, {
      bookkeeping: async () => {
        throw new Error("disk full");
      },
    });
    const result = await runWith(state, { activity });
    assert.equal(result.status, "human-review");
    assert.equal(operations(tracker).includes("add"), false);
    const saved = await savedRecord(state, "activity-task");
    assert.equal(saved.activity?.sync, undefined);
    assert.equal(JSON.stringify(saved).includes('"pending"'), false);
  }));

// The label follows the saved record, reloaded before every observation: an add needs a running record and a
// removal needs an ended one.
const rewriteSaved = async (
  state: string,
  change: (saved: ActivityRecord) => void,
) => {
  const { writeFile } = await import("node:fs/promises");
  const saved = await savedRecord(state, "activity-task");
  change(saved);
  await writeFile(join(state, "activity-task.json"), JSON.stringify(saved));
};

test("no label is added when the saved record is no longer running at the first reload", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker();
    const { activity } = request(state, tracker, {
      createTracker: async () => {
        await rewriteSaved(state, (saved) => {
          saved.status = "human-review";
        });
        return tracker;
      },
    });
    await runWith(state, { activity });
    assert.equal(operations(tracker).includes("add"), false);
    assert.equal(tracker.labels.includes(LABEL), false);
  }));

test("no label is removed while the saved record is not at an end", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker();
    let builds = 0;
    const { activity } = request(state, tracker, {
      createTracker: async () => {
        builds += 1;
        // The second build is the removal after the run ended: the record has been put back to running.
        if (builds === 2)
          await rewriteSaved(state, (saved) => {
            saved.status = "running";
          });
        return tracker;
      },
    });
    await runWith(state, { activity });
    assert.equal(builds, 2);
    assert.equal(operations(tracker).includes("remove"), false);
    assert.equal(tracker.labels.includes(LABEL), true);
  }));
