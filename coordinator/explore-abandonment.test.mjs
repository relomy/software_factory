// Explore: a crashed investigation, explicit local abandonment, then a separately requested label repair, and the
// one-time legacy cleanup that unblocks managed admission. Real Explore executions over temporary Git repositories
// with an injected tracker; never a model, GitHub or the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repairActivity } from "./activity-repair.mjs";
import { exploreResolved } from "./activity.mjs";
import { fakeTracker, operations } from "./activity-fixtures.mjs";
import { abandonSaved } from "./activity-repair-fixtures.mjs";
import { LABEL, withExploreFixture } from "./explore-activity-fixtures.mjs";

const stuck = (labels = ["bug"]) =>
  fakeTracker({
    labels,
    hooks: {
      remove: () => {
        throw new Error("GitHub unavailable");
      },
    },
  });

// An Explore record exactly as a crash strands it: the file saved when the investigation phase started, with the
// activity accepted and the label added, and no end saved.
async function crashedExplore(fixture, tracker = stuck()) {
  let snapshot;
  const seams = fixture.seams({
    tracker,
    run: async () => {
      const name = (await readdir(fixture.canonical)).find((item) =>
        /^explore-.*\.json$/u.test(item)
      );
      snapshot = { name, text: await readFile(join(fixture.canonical, name)) };
      throw new Error("simulated crash");
    },
  });
  await fixture.run(fixture.args(), seams.dependencies);
  const taskId = snapshot.name.slice(0, -5);
  await writeFile(join(fixture.canonical, snapshot.name), snapshot.text);
  const saved = JSON.parse(snapshot.text);
  assert.equal(saved.terminationReason, null);
  assert.equal(saved.finalEndedAt, undefined);
  return { taskId, tracker, saved };
}

const repair = (fixture, taskId, overrides = {}) =>
  repairActivity({
    stateDirectory: fixture.canonical,
    canonicalDirectory: fixture.canonical,
    taskId,
    createTracker: () => overrides.tracker,
    ...overrides,
  });

const read = async (fixture, taskId) =>
  JSON.parse(await readFile(join(fixture.canonical, `${taskId}.json`), "utf8"));

const mutate = async (fixture, taskId, change) => {
  const state = await read(fixture, taskId);
  const replaced = change(state);
  await writeFile(
    join(fixture.canonical, `${taskId}.json`),
    typeof replaced === "string" ? replaced : JSON.stringify(replaced ?? state)
  );
};

const abandonEvent = (state) =>
  state.events.find((event) => event.type === "operator-abandoned");

test("a crashed Explore is refused by repair, abandoned locally with no label change, then repaired separately", () =>
  withExploreFixture(async (fixture) => {
    const { taskId, tracker: remote } = await crashedExplore(
      fixture,
      stuck(["bug", "later-added"])
    );
    assert.equal(remote.labels.includes(LABEL), true);

    const early = fakeTracker({ labels: [...remote.labels] });
    await assert.rejects(
      repair(fixture, taskId, { tracker: early }),
      /without trustworthy final-end evidence/
    );
    assert.deepEqual(early.calls, []);

    const callsBefore = remote.calls.length;
    await abandonSaved(fixture.canonical, taskId);
    assert.equal(remote.calls.length, callsBefore);
    assert.equal(remote.labels.includes(LABEL), true);
    const before = await read(fixture, taskId);
    assert.equal(before.terminationReason, "interrupted");

    const tracker = fakeTracker({ labels: [...remote.labels] });
    const outcome = await repair(fixture, taskId, { tracker });
    assert.equal(outcome.status, "confirmed");
    assert.deepEqual(tracker.labels, ["bug", "later-added"]);
    assert.deepEqual(operations(tracker), ["read", "remove", "read"]);

    const after = await read(fixture, taskId);
    for (const key of [
      "terminationReason",
      "endedAt",
      "investigationOutcome",
      "publication",
      "report",
    ])
      assert.deepEqual(after[key], before[key], key);
    // The abandonment is never rewritten into cleanup evidence.
    assert.equal(after.finalEndedAt, undefined);
    assert.deepEqual(abandonEvent(after), abandonEvent(before));
    assert.equal(after.activity.sync.source, "repair");
    const event = after.events.at(-1);
    assert.equal(event.type, "activity-repair");
    assert.equal(event.basis, "operator-abandonment");
  }));

test("an abandoned Explore record no longer blocks managed admission, and the one-time legacy cleanup unblocks it", () =>
  withExploreFixture(async (fixture) => {
    // A pre-existing record no legacy rule accepts: a clean `normal` termination that was later published.
    const legacy = {
      taskId: "explore-legacy",
      runId: "explore-legacy",
      kind: "explore",
      repo: "owner/project",
      issue: 5,
      investigationOutcome: "complete",
      terminationReason: "normal",
      publication: { status: "published" },
      history: [],
    };
    await writeFile(
      join(fixture.canonical, "explore-legacy.json"),
      JSON.stringify(legacy)
    );
    const refusedTracker = fakeTracker({ labels: ["bug"] });
    const refusedSeams = fixture.seams({ tracker: refusedTracker });
    const refused = await fixture.run(
      fixture.args(),
      refusedSeams.dependencies,
      {
        rejects: true,
      }
    );
    assert.match(
      refused.thrown.message,
      /Managed activity refused.*explore-legacy/u
    );
    assert.deepEqual(refusedTracker.calls, []);
    assert.equal(refusedSeams.phaseRunners.length, 0);

    // The operator inspects (status shows the digest), stops anything left and abandons that one record.
    await abandonSaved(fixture.canonical, "explore-legacy");
    assert.equal(exploreResolved(await read(fixture, "explore-legacy")), true);

    const tracker = fakeTracker({ labels: ["bug"] });
    const out = await fixture.run(
      fixture.args(),
      fixture.seams({ tracker }).dependencies
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.equal(operations(tracker).includes("add"), true);
    // The abandoned legacy record is preserved, and it is still not repairable (no source association).
    assert.equal(
      abandonEvent(await read(fixture, "explore-legacy")).execution.kind,
      "explore"
    );
    await assert.rejects(
      repair(fixture, "explore-legacy", { tracker }),
      /no source association/
    );
  }));

const evidenceRefusals = {
  "an abandonment of another task": (state) => {
    abandonEvent(state).execution.taskId = "explore-other";
  },
  "an abandonment of an engine execution": (state) => {
    abandonEvent(state).execution.kind = "engine";
  },
  "an abandonment of another run": (state) => {
    abandonEvent(state).execution.runId = "explore-other";
  },
  "an abandonment without the stopped-work attestation": (state) => {
    abandonEvent(state).attestation.stoppedWorkAttested = false;
  },
  "an abandonment with an unreadable time": (state) => {
    abandonEvent(state).at = "yesterday";
  },
  "two abandonments": (state) => {
    state.events.push({ ...abandonEvent(state) });
  },
  "an abandonment of a record with no recorded end": (state) => {
    delete state.endedAt;
  },
  "an abandonment of a record with no termination": (state) => {
    state.terminationReason = null;
  },
  "an abandonment that predates the current attempt": (state) => {
    const index = state.events.findIndex(
      (event) => event.type === "operator-abandoned"
    );
    const [event] = state.events.splice(index, 1);
    state.events.unshift(event);
  },
};

for (const [name, change] of Object.entries(evidenceRefusals)) {
  test(`Explore repair and managed admission refuse ${name}`, () =>
    withExploreFixture(async (fixture) => {
      const { taskId } = await crashedExplore(fixture);
      await abandonSaved(fixture.canonical, taskId);
      await mutate(fixture, taskId, change);
      const before = await readFile(
        join(fixture.canonical, `${taskId}.json`),
        "utf8"
      );
      const tracker = fakeTracker({ labels: [LABEL] });
      await assert.rejects(
        repair(fixture, taskId, { tracker }),
        /abandonment evidence|without trustworthy final-end evidence/
      );
      assert.deepEqual(tracker.calls, []);
      assert.equal(
        await readFile(join(fixture.canonical, `${taskId}.json`), "utf8"),
        before
      );

      // The same untrustworthy record is never read as resolved for unrelated managed work either.
      const admission = fakeTracker({ labels: ["bug"] });
      const seams = fixture.seams({ tracker: admission });
      const out = await fixture.run(fixture.args(), seams.dependencies, {
        rejects: true,
      });
      assert.match(out.thrown.message, /Managed activity refused/u);
      assert.deepEqual(admission.calls, []);
      assert.equal(seams.phaseRunners.length, 0);
    }));
}

test("another unresolved record still blocks an abandoned Explore repair, and abandoning one record preserves the others", () =>
  withExploreFixture(async (fixture) => {
    const { taskId } = await crashedExplore(fixture);
    await writeFile(
      join(fixture.canonical, "task-b.json"),
      JSON.stringify({
        taskId: "task-b",
        status: "running",
        currentPhase: "checks",
        history: [],
        events: [],
      })
    );
    const other = await readFile(
      join(fixture.canonical, "task-b.json"),
      "utf8"
    );
    await abandonSaved(fixture.canonical, taskId);
    assert.equal(
      await readFile(join(fixture.canonical, "task-b.json"), "utf8"),
      other
    );
    const tracker = fakeTracker({ labels: [LABEL] });
    await assert.rejects(
      repair(fixture, taskId, { tracker }),
      /task-b.json is an unresolved running execution/
    );
    assert.deepEqual(tracker.calls, []);

    await rm(join(fixture.canonical, "task-b.json"));
    assert.equal(
      (await repair(fixture, taskId, { tracker })).status,
      "confirmed"
    );
  }));

test("a delayed old Explore effect drifts the label after an abandonment repair; a later fresh repair converges", () =>
  withExploreFixture(async (fixture) => {
    const { taskId } = await crashedExplore(fixture);
    await abandonSaved(fixture.canonical, taskId);
    const labels = [LABEL, "bug"];
    const tracker = fakeTracker({ labels });
    assert.equal(
      (await repair(fixture, taskId, { tracker })).status,
      "confirmed"
    );
    labels.push(LABEL);
    assert.equal(
      (await repair(fixture, taskId, { tracker })).status,
      "confirmed"
    );
    assert.deepEqual(labels, ["bug"]);
  }));
