// Explicit repair of a stale activity label for safely ended Explore records, at the coordinator command seam: real
// Explore executions over temporary Git repositories, injected tracker. Never a model, GitHub or the real home.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repairActivity } from "./activity-repair.mjs";
import { fakeTracker, operations } from "./activity-fixtures.mjs";
import { LABEL, withExploreFixture } from "./explore-activity-fixtures.mjs";

const failing = () => {
  throw new Error("GitHub unavailable");
};

// Runs one Explore execution in the canonical directory whose label removal fails, leaving the label stale.
async function endedExplore(fixture, { directory = fixture.canonical } = {}) {
  const tracker = fakeTracker({
    labels: ["bug"],
    hooks: { remove: failing },
  });
  const seams = fixture.seams({ tracker });
  const out = await fixture.run(
    fixture.args(
      directory === fixture.canonical ? [] : ["--state-dir", directory]
    ),
    seams.dependencies
  );
  assert.equal(out.code, 0, out.err.join("\n"));
  const record = await fixture.savedExplore(directory);
  assert.equal(tracker.labels.includes(LABEL), true);
  return { record, taskId: record.taskId, labels: [...tracker.labels] };
}

const repair = (fixture, taskId, overrides = {}) =>
  repairActivity({
    stateDirectory: fixture.canonical,
    canonicalDirectory: fixture.canonical,
    taskId,
    createTracker: () => overrides.tracker,
    ...overrides,
  });

const savedRecord = async (fixture, taskId) =>
  JSON.parse(await readFile(join(fixture.canonical, `${taskId}.json`), "utf8"));

test("a safely ended Explore record's stale label is removed once, keeping the final-end facts and unrelated labels", () =>
  withExploreFixture(async (fixture) => {
    const { record, taskId, labels } = await endedExplore(fixture);
    const tracker = fakeTracker({ labels: [...labels, "later-added"] });
    const outcome = await repair(fixture, taskId, { tracker });
    assert.equal(outcome.status, "confirmed");
    assert.deepEqual(tracker.labels, ["bug", "later-added"]);
    assert.deepEqual(operations(tracker), ["read", "remove", "read"]);
    const after = await savedRecord(fixture, taskId);
    // Repair never rewrites an end, outcome or publication fact.
    for (const key of [
      "finalEndedAt",
      "terminationReason",
      "investigationOutcome",
      "publication",
      "report",
    ])
      assert.deepEqual(after[key], record[key], key);
    assert.equal(after.activity.sync.source, "repair");
    assert.equal(after.activity.sync.status, "confirmed");
    assert.equal(after.events.at(-1).type, "activity-repair");
  }));

test("an Explore label that is already correct is a verified no-op", () =>
  withExploreFixture(async (fixture) => {
    const { taskId } = await endedExplore(fixture);
    const tracker = fakeTracker({ labels: ["bug"] });
    const outcome = await repair(fixture, taskId, { tracker });
    assert.equal(outcome.status, "unchanged");
    assert.deepEqual(operations(tracker), ["read"]);
  }));

test("a fresh repair converges after an unknown effect of the previous one", () =>
  withExploreFixture(async (fixture) => {
    const { taskId, labels } = await endedExplore(fixture);
    let reads = 0;
    const tracker = fakeTracker({
      labels: [...labels],
      hooks: {
        // The first removal takes effect remotely, but its verification cannot be read.
        read: (_request, current) => {
          reads += 1;
          if (reads === 2) throw new Error("GitHub unavailable");
          return [...current];
        },
      },
    });
    const first = await repair(fixture, taskId, { tracker });
    assert.equal(first.status, "unknown");
    assert.equal(tracker.labels.includes(LABEL), false);
    const second = await repair(fixture, taskId, { tracker });
    assert.equal(second.status, "unchanged");
  }));

test("an Explore record without final-end evidence is refused, whatever its termination", () =>
  withExploreFixture(async (fixture) => {
    const { taskId } = await endedExplore(fixture);
    const path = join(fixture.canonical, `${taskId}.json`);
    const saved = JSON.parse(await readFile(path, "utf8"));
    for (const terminationReason of [
      null,
      "normal",
      "deadline",
      "interrupted",
    ]) {
      const { finalEndedAt: _ended, ...unresolved } = saved;
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(
        path,
        JSON.stringify({ ...unresolved, terminationReason })
      );
      const tracker = fakeTracker({ labels: [LABEL] });
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        repair(fixture, taskId, { tracker }),
        /without trustworthy final-end evidence/u,
        String(terminationReason)
      );
      assert.deepEqual(tracker.calls, []);
    }
  }));

test("legacy and untrustworthily abandoned Explore records are refused, not repaired", () =>
  withExploreFixture(async (fixture) => {
    const base = {
      kind: "explore",
      repo: "owner/project",
      issue: 9,
      investigationOutcome: "complete",
      publication: { status: "published" },
      history: [],
    };
    const cases = [
      [
        "explore-legacy",
        {
          ...base,
          terminationReason: "execution-failure",
          error: "runner exploded",
        },
        /no source association/u,
      ],
      [
        "explore-abandoned",
        {
          ...base,
          terminationReason: "interrupted",
          endedAt: "2026-11-15T12:00:00.000Z",
          events: [{ type: "operator-abandoned" }],
        },
        /abandonment evidence that cannot be trusted/u,
      ],
    ];
    for (const [taskId, record, message] of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(
        join(fixture.canonical, `${taskId}.json`),
        JSON.stringify({ ...record, taskId, runId: taskId })
      );
      const tracker = fakeTracker({ labels: [LABEL] });
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(repair(fixture, taskId, { tracker }), message);
      assert.deepEqual(tracker.calls, []);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await rm(join(fixture.canonical, `${taskId}.json`));
    }
  }));

test("an old selection cannot clear a newer unresolved execution of either kind", () =>
  withExploreFixture(async (fixture) => {
    const { taskId } = await endedExplore(fixture);
    for (const [name, newer] of [
      [
        "task-newer",
        { taskId: "task-newer", status: "running", currentPhase: "checks" },
      ],
      [
        "explore-newer",
        {
          taskId: "explore-newer",
          runId: "explore-newer",
          kind: "explore",
          terminationReason: null,
          publication: { status: "not-published" },
        },
      ],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(
        join(fixture.canonical, `${name}.json`),
        JSON.stringify(newer)
      );
      const tracker = fakeTracker({ labels: [LABEL] });
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        repair(fixture, taskId, { tracker }),
        /unresolved running execution|Explore record without trustworthy final-end evidence/u,
        name
      );
      assert.deepEqual(tracker.calls, []);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await rm(join(fixture.canonical, `${name}.json`));
    }
  }));
