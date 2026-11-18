// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";
import {
  SOURCE,
  coordinatorIdentity,
  fakeTracker,
  operations,
  outcomeOf,
  savedState,
  scenario,
  taskNamed,
} from "./activity-fixtures.mjs";

const LABEL = "agent:in-progress";
const never = () => new Promise(() => {});

async function withDirectories(body) {
  const root = await mkdtemp(join(tmpdir(), "factory-activity-fail-"));
  try {
    await body({ root, state: join(root, "state") });
  } finally {
    await chmod(join(root, "state"), 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

const request = (state, tracker, extra = {}) => {
  const warnings = [];
  return {
    warnings,
    activity: {
      source: SOURCE,
      createTracker: () => tracker,
      canonicalDirectory: state,
      warn: (message) => warnings.push(message),
      budgetMs: 200,
      ...extra,
    },
  };
};

async function runWith(state, options, runner = scenario("human-review")) {
  return runTask(taskNamed("activity-task"), runner, state, {
    coordinatorIdentity,
    ...options,
  }).catch((error) => ({ error }));
}

// The control run is the same execution with no activity request at all.
async function control(root) {
  const directory = join(root, "control");
  await runWith(directory, {});
  return outcomeOf(await savedState(directory, "activity-task"));
}

const boundaries = {
  "tracker construction fails": () => ({
    extra: {
      createTracker: () => {
        throw new Error("no usable credential");
      },
    },
  }),
  "reading labels fails": () => ({
    tracker: fakeTracker({
      hooks: {
        read: () => {
          throw new Error("observation unavailable");
        },
      },
    }),
  }),
  "the add fails without effect": () => ({
    tracker: fakeTracker({
      hooks: {
        add: () => {
          throw new Error("add refused");
        },
      },
    }),
  }),
  "the remove fails without effect": () => ({
    tracker: fakeTracker({
      hooks: {
        remove: () => {
          throw new Error("remove refused");
        },
      },
    }),
  }),
  "verification reads fail": () => {
    let reads = 0;
    return {
      tracker: fakeTracker({
        hooks: {
          read: (_, labels) => {
            reads += 1;
            if (reads % 2 === 0) throw new Error("verification unavailable");
            return [...labels];
          },
        },
      }),
    };
  },
  "the add hangs past the budget": () => ({
    tracker: fakeTracker({ hooks: { add: never } }),
  }),
  "the remove hangs past the budget": () => ({
    tracker: fakeTracker({ hooks: { remove: never } }),
  }),
  "the prerequisite checkpoint cannot be saved": () => ({
    extra: {
      bookkeeping: async (diagnostic, save) => {
        if (diagnostic.status === "pending") throw new Error("disk full");
        return save();
      },
    },
  }),
  "the acknowledgement checkpoint cannot be saved": () => ({
    extra: {
      bookkeeping: async (diagnostic, save) => {
        if (diagnostic.status === "confirmed") throw new Error("disk full");
        return save();
      },
    },
  }),
};

for (const [name, build] of Object.entries(boundaries)) {
  test(`${name}: the outcome, work and exit match the control run, with only bounded warnings and diagnostics`, () =>
    withDirectories(async ({ root, state }) => {
      const { tracker = fakeTracker(), extra } = build();
      const { activity, warnings } = request(state, tracker, extra);
      const result = await runWith(state, { activity });
      assert.equal(result.error, undefined);
      const saved = await savedState(state, "activity-task");
      assert.deepEqual(outcomeOf(saved), await control(root));
      assert.equal(JSON.stringify(saved).includes("Error:"), false);
      assert.equal((saved.activity.sync?.detail ?? "").length <= 301, true);
      assert.notEqual(warnings.length, 0);
    }));
}

test("a failed prerequisite checkpoint skips the mutation, and a failed acknowledgement is never claimed confirmed", () =>
  withDirectories(async ({ state }) => {
    const first = fakeTracker();
    const { activity } = request(state, first, {
      bookkeeping: async (diagnostic, save) => {
        if (diagnostic.status === "pending") throw new Error("disk full");
        return save();
      },
    });
    await runWith(state, { activity });
    assert.equal(operations(first).includes("add"), false);
    assert.equal(operations(first).includes("remove"), false);

    await rm(state, { recursive: true });
    const second = fakeTracker();
    const unacknowledged = request(state, second, {
      bookkeeping: async (diagnostic, save) => {
        if (diagnostic.status === "confirmed") throw new Error("disk full");
        return save();
      },
    });
    await runWith(state, { activity: unacknowledged.activity });
    // The add happened and the acknowledgement failed to save: the record never says confirmed.
    assert.equal(operations(second).includes("add"), true);
    const saved = await savedState(state, "activity-task");
    assert.equal(saved.activity.sync.status, "pending");
    assert.equal(JSON.stringify(saved).includes('"confirmed"'), false);
  }));

test("a lost acknowledgement after a successful effect is settled by observation, not replayed", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker({
      hooks: {
        add: (call, labels) => {
          labels.push(call.label);
          throw new Error("connection reset after the request was accepted");
        },
      },
    });
    const { activity } = request(state, tracker);
    const result = await runWith(state, { activity });
    assert.equal(result.status, "human-review");
    assert.equal(operations(tracker).filter((op) => op === "add").length, 1);
    assert.equal(tracker.labels.includes(LABEL), false);
  }));

test("one observation-based retry reloads local and remote facts, preserves concurrent labels, then stops", () =>
  withDirectories(async ({ state }) => {
    let adds = 0;
    const tracker = fakeTracker({
      labels: ["bug"],
      hooks: {
        add: (call, labels) => {
          adds += 1;
          // The first effect is lost; a human adds a label at the same time.
          if (adds === 1) labels.push("human-added");
          else labels.push(call.label);
        },
      },
    });
    const { activity } = request(state, tracker);
    await runWith(state, { activity });
    assert.deepEqual(operations(tracker).slice(0, 6), [
      "read",
      "add",
      "read",
      "read",
      "add",
      "read",
    ]);
    assert.deepEqual(tracker.labels.toSorted(), ["bug", "human-added"]);

    await rm(state, { recursive: true });
    const stubborn = fakeTracker({ hooks: { add: () => {} } });
    const second = request(state, stubborn);
    const result = await runWith(state, { activity: second.activity });
    assert.equal(result.status, "human-review");
    // Never a third attempt.
    assert.equal(operations(stubborn).filter((op) => op === "add").length, 2);
    assert.equal(
      (await savedState(state, "activity-task")).activity.sync.status,
      "unchanged"
    );
  }));

test("a retry stops when current local facts can no longer be observed safely", () =>
  withDirectories(async ({ state }) => {
    let adds = 0;
    const tracker = fakeTracker({
      hooks: {
        add: async () => {
          adds += 1;
          // The saved record changes underneath (another attempt owns it): the retry must not mutate.
          const saved = await savedState(state, "activity-task");
          saved.activity.attempt = "someone-else";
          const { writeFile } = await import("node:fs/promises");
          await writeFile(
            join(state, "activity-task.json"),
            JSON.stringify(saved)
          );
        },
      },
    });
    const { activity } = request(state, tracker);
    await runWith(state, { activity });
    assert.equal(adds, 1);
  }));

test("the budget cancels the transport through its signal and records an unknown effect", () =>
  withDirectories(async ({ state }) => {
    let seen;
    const diagnostics = [];
    const tracker = fakeTracker({
      hooks: {
        add: (call) => {
          seen = call.signal;
          return never();
        },
      },
    });
    const { activity } = request(state, tracker, {
      budgetMs: 50,
      bookkeeping: async (diagnostic, save) => {
        diagnostics.push(diagnostic.status);
        return save();
      },
    });
    await runWith(state, { activity });
    assert.equal(seen.aborted, true);
    assert.deepEqual(diagnostics.slice(0, 2), ["pending", "unknown"]);
  }));

test("a delayed local completion never mutates the saved record after the run", () =>
  withDirectories(async ({ state }) => {
    let finish;
    const late = new Promise((resolve) => {
      finish = resolve;
    });
    const tracker = fakeTracker({
      hooks: {
        add: async (call, labels) => {
          await late;
          labels.push(call.label);
        },
      },
    });
    const { activity } = request(state, tracker, { budgetMs: 30 });
    await runWith(state, { activity });
    const before = await readFile(join(state, "activity-task.json"), "utf8");
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      await readFile(join(state, "activity-task.json"), "utf8"),
      before
    );
  }));

test("no removal follows when the authoritative terminal save failed", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker();
    const { activity } = request(state, tracker);
    const inner = scenario("human-review");
    const runner = {
      run: async (phase, context) => {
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
    assert.equal((await savedState(state, "activity-task")).status, "running");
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
      outcomeOf(await savedState(state, "activity-task")),
      outcomeOf(await savedState(join(root, "control"), "activity-task"))
    );
  }));

test("a tracker built after the budget never saves its writer identity into the finished run", () =>
  withDirectories(async ({ state }) => {
    let finish;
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
    finish();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = await readFile(join(state, "activity-task.json"), "utf8");
    assert.equal(after, before);
    assert.equal(JSON.parse(after).writerIdentity, undefined);
  }));

test("a tracker built in time has its writer identity saved with the first recorded attempt, before any label change", () =>
  withDirectories(async ({ state }) => {
    const identity = { mode: "gh-fallback", login: "operator" };
    let atAdd;
    const tracker = fakeTracker({
      observe: async (operation) => {
        if (operation === "add")
          atAdd = (await savedState(state, "activity-task")).writerIdentity;
      },
    });
    const { activity } = request(state, tracker, {
      createTracker: async () => ({ tracker, identity }),
    });
    await runWith(state, { activity });
    assert.deepEqual(atAdd, identity);
    assert.deepEqual(
      (await savedState(state, "activity-task")).writerIdentity,
      identity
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
    const saved = await savedState(state, "activity-task");
    assert.equal(saved.activity.sync, undefined);
    assert.equal(JSON.stringify(saved).includes('"pending"'), false);
  }));

// The label follows the saved record, reloaded before every observation: an add needs a running record and a
// removal needs an ended one.
const rewriteSaved = async (state, change) => {
  const { writeFile } = await import("node:fs/promises");
  const saved = await savedState(state, "activity-task");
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
