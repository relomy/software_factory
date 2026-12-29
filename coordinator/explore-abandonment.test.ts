// Explore: a crashed investigation and its explicit local abandonment, which leaves the label for the operator to
// remove in GitHub, and the one-time legacy cleanup that unblocks managed admission. Real Explore executions over temporary Git repositories
// with an injected tracker; never a model, GitHub or the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { exploreResolved } from "./saved-record-end.ts";
import { abandonSaved } from "./activity-repair-fixtures.ts";
import { LABEL } from "./explore-activity-fixtures.ts";
import {
  fakeTracker,
  operations,
  withExploreFixture,
  type ExploreActivityFixture,
  type FakeTracker,
} from "./explore-activity-typed-fixtures.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";

type State = Record<string, unknown>;

const stuck = (labels = ["bug"]): FakeTracker =>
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
async function crashedExplore(
  fixture: ExploreActivityFixture,
  tracker = stuck(),
) {
  let snapshot: { name: string; text: Buffer } | undefined;
  const seams = fixture.seams({
    tracker,
    run: async () => {
      const name = (await readdir(fixture.canonical)).find((item) =>
        /^explore-.*\.json$/u.test(item),
      );
      assert.ok(name);
      snapshot = { name, text: await readFile(join(fixture.canonical, name)) };
      throw new Error("simulated crash");
    },
  });
  await fixture.run(fixture.args(), seams.dependencies);
  assert.ok(snapshot);
  const taskId = snapshot.name.slice(0, -5);
  await writeFile(join(fixture.canonical, snapshot.name), snapshot.text);
  const saved = readJson(snapshot.text.toString());
  assert.ok(isRecord(saved));
  assert.equal(saved.terminationReason, null);
  assert.equal(saved.finalEndedAt, undefined);
  return { taskId, tracker, saved };
}

const read = async (
  fixture: ExploreActivityFixture,
  taskId: string,
): Promise<State> => {
  const state = readJson(
    await readFile(join(fixture.canonical, `${taskId}.json`), "utf8"),
  );
  assert.ok(isRecord(state));
  return state;
};

const mutate = async (
  fixture: ExploreActivityFixture,
  taskId: string,
  change: (state: State) => unknown,
) => {
  const state = await read(fixture, taskId);
  const replaced = change(state);
  await writeFile(
    join(fixture.canonical, `${taskId}.json`),
    typeof replaced === "string" ? replaced : JSON.stringify(replaced ?? state),
  );
};

const recordOf = (value: unknown): State => {
  assert.ok(isRecord(value));
  return value;
};

const eventsOf = (state: State): unknown[] => {
  const { events } = state;
  assert.ok(Array.isArray(events));
  return events;
};

const abandonEvent = (state: State) =>
  recordOf(
    eventsOf(state).find(
      (event) => isRecord(event) && event.type === "operator-abandoned",
    ),
  );

test("a crashed Explore is abandoned locally with no label change and no rewrite of its end facts", () =>
  withExploreFixture(async (fixture) => {
    const { taskId, tracker: remote } = await crashedExplore(
      fixture,
      stuck(["bug", "later-added"]),
    );
    assert.equal(remote.labels.includes(LABEL), true);

    const callsBefore = remote.calls.length;
    await abandonSaved(fixture.canonical, taskId);
    assert.equal(remote.calls.length, callsBefore);
    assert.equal(remote.labels.includes(LABEL), true);
    const after = await read(fixture, taskId);
    assert.equal(after.terminationReason, "interrupted");
    // The abandonment is never rewritten into cleanup evidence.
    assert.equal(after.finalEndedAt, undefined);
    assert.equal(recordOf(abandonEvent(after).execution).kind, "explore");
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
      JSON.stringify(legacy),
    );
    const refusedTracker = fakeTracker({ labels: ["bug"] });
    const refusedSeams = fixture.seams({ tracker: refusedTracker });
    const refused = await fixture.run(
      fixture.args(),
      refusedSeams.dependencies,
      {
        rejects: true,
      },
    );
    assert.match(
      refused.thrown.message,
      /Managed activity refused.*explore-legacy/u,
    );
    assert.deepEqual(refusedTracker.calls, []);
    assert.equal(refusedSeams.phaseRunners.length, 0);

    // The operator inspects (status shows the digest), stops anything left and abandons that one record.
    await abandonSaved(fixture.canonical, "explore-legacy");
    assert.equal(exploreResolved(await read(fixture, "explore-legacy")), true);

    const tracker = fakeTracker({ labels: ["bug"] });
    const out = await fixture.run(
      fixture.args(),
      fixture.seams({ tracker }).dependencies,
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.equal(operations(tracker).includes("add"), true);
    // The abandoned legacy record is preserved.
    assert.equal(
      recordOf(abandonEvent(await read(fixture, "explore-legacy")).execution)
        .kind,
      "explore",
    );
  }));

const evidenceRefusals: Record<string, (state: State) => void> = {
  "an abandonment of another task": (state) => {
    recordOf(abandonEvent(state).execution).taskId = "explore-other";
  },
  "an abandonment of an engine execution": (state) => {
    recordOf(abandonEvent(state).execution).kind = "engine";
  },
  "an abandonment of another run": (state) => {
    recordOf(abandonEvent(state).execution).runId = "explore-other";
  },
  "an abandonment without the stopped-work attestation": (state) => {
    recordOf(abandonEvent(state).attestation).stoppedWorkAttested = false;
  },
  "an abandonment with an unreadable time": (state) => {
    abandonEvent(state).at = "yesterday";
  },
  "two abandonments": (state) => {
    eventsOf(state).push({ ...abandonEvent(state) });
  },
  "an abandonment of a record with no recorded end": (state) => {
    delete state.endedAt;
  },
  "an abandonment of a record with no termination": (state) => {
    state.terminationReason = null;
  },
  "an abandonment that predates the current attempt": (state) => {
    const events = eventsOf(state);
    const index = events.findIndex(
      (event) => isRecord(event) && event.type === "operator-abandoned",
    );
    const [event] = events.splice(index, 1);
    events.unshift(event);
  },
};

for (const [name, change] of Object.entries(evidenceRefusals)) {
  test(`Explore managed admission refuses ${name}`, () =>
    withExploreFixture(async (fixture) => {
      const { taskId } = await crashedExplore(fixture);
      await abandonSaved(fixture.canonical, taskId);
      await mutate(fixture, taskId, change);

      // An untrustworthy abandonment is never read as resolved for unrelated managed work.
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

test("abandoning one Explore record preserves the others", () =>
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
      }),
    );
    const other = await readFile(
      join(fixture.canonical, "task-b.json"),
      "utf8",
    );
    await abandonSaved(fixture.canonical, taskId);
    assert.equal(
      await readFile(join(fixture.canonical, "task-b.json"), "utf8"),
      other,
    );
  }));
