// An explicit operator abandonment of an engine execution, at the coordinator command seam: real engine executions,
// the production `abandon` code, temporary directories and an injected label tracker. Never a model, GitHub or the
// real home directory. Abandonment never changes a label: the operator removes a stale one in GitHub.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  SOURCE,
  coordinatorIdentity,
  scenario,
  taskNamed,
} from "./activity-fixtures.ts";
import {
  LABEL,
  abandonSaved,
  crashedRun,
} from "./activity-repair-fixtures.mjs";
import { fakeTracker, withCanonical } from "./activity-typed-fixtures.ts";
import { savedRecord } from "./activity-record-fixtures.ts";
import { fields } from "./shape-parsers.ts";

test("abandoning a crashed execution leaves its label and every other record alone", () =>
  withCanonical(async ({ canonical }) => {
    // Two crashes can only coexist as saved files: the second would have been refused admission live.
    const crashed = await crashedRun(canonical, { id: "task-b" });
    const saved = fields(crashed.saved, "the crashed record");
    await writeFile(
      join(canonical, "task-a.json"),
      JSON.stringify({ ...saved, taskId: "task-a" }),
    );
    const callsBefore = crashed.tracker.calls.length;
    const otherBefore = await readFile(join(canonical, "task-b.json"), "utf8");
    await abandonSaved(canonical, "task-a");
    assert.equal(
      await readFile(join(canonical, "task-b.json"), "utf8"),
      otherBefore,
    );
    assert.equal(crashed.tracker.labels.includes(LABEL), true);
    assert.equal(crashed.tracker.calls.length, callsBefore);
    assert.equal((await savedRecord(canonical, "task-a")).status, "failed");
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
        /abandoned by the operator/,
      );
    }
    assert.equal(
      await readFile(join(canonical, "task-a.json"), "utf8"),
      before,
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
      },
    );
    assert.equal(result.status, "human-review");
    assert.equal(tracker.labels.includes(LABEL), false);
    assert.equal(
      (await savedRecord(canonical, "task-a")).events.at(-1)?.type,
      "operator-abandoned",
    );
  }));
