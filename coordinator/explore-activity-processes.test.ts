// Lease and activity behavior across two actual coordinator processes for Explore, paused by deterministic file
// barriers at accepted investigation, the early outcome save, runner close, the final-end save and final label
// synchronization. Engine, Explore and publication contenders. No live model or GitHub; the one deliberate wait holds
// a pause past the label synchronization budget, and no outcome depends on timing.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { LABEL } from "./activity-process-fixture.ts";
import { listLeases } from "./lease.ts";
import { withFixture } from "./explore-activity-process-fixture.ts";

// The pause points in the order one Explore reaches them. A single run is held at each in turn, with the full set of
// contenders probed at every pause, and then released to the next.
const points = [
  "accepted",
  "runner-close",
  "early-save",
  "final-save",
  "final-sync",
];

test(
  "engine, Explore and publication contenders fail promptly at every pause point of an Explore, then proceed after release",
  { timeout: 120_000 },
  () =>
    withFixture(
      async ({
        canonical,
        alias,
        explore,
        publish,
        engine,
        labels,
        calls,
        exploreRecord,
      }) => {
        const first = explore("a", 9, { barriers: points });
        for (const [index, point] of points.entries()) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          await first.reached(point);
          // The lease is held through cleanup, the final-end save and the final synchronization.
          assert.equal(
            // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
            (await listLeases(canonical)).length,
            1,
            point,
          );
          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          assert.equal((await labels()).includes(LABEL), true, point);
          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          const runId = (await exploreRecord()).taskId;

          const contenders = [
            explore(`b${index}0`, 9),
            explore(`b${index}1`, 9, { stateDir: alias }),
            publish(`b${index}2`, runId),
            engine(`b${index}4`, 8),
          ];
          for (const contender of contenders) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
            const result = await contender.done;
            assert.notEqual(result.code, 0, point);
            assert.match(result.stderr, /single-active-task lease/u);
          }
          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          assert.equal((await labels()).includes(LABEL), true, point);
          // Refused commands made no label call.
          assert.equal(
            // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
            (await calls()).some(
              (line) => line.startsWith("b") && !line.endsWith("writers"),
            ),
            false,
            point,
          );

          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          await first.release(point);
        }
        const finished = await first.done;
        assert.equal(finished.code, 0, finished.stderr);
        assert.deepEqual(await labels(), ["bug"]);
        assert.deepEqual(await listLeases(canonical), []);

        // Released: the same commands now proceed.
        const record = await exploreRecord();
        assert.equal(typeof record.finalEndedAt, "string");
        for (const start of [
          () => publish("c0", record.taskId),
          () => explore("c2", 9),
        ]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          const result = await start().done;
          assert.equal(result.code, 0, result.stderr);
        }
        assert.deepEqual(await labels(), ["bug"]);
      },
    ),
);

// The budget of the case below, in place of production's 10 s: it still has to hold the real label work of a loaded
// host, and the pause has to outlast it.
const BUDGET_MS = 2_000;

test(
  "an Explore held at final-save for longer than the label synchronization budget still removes its label after release",
  { timeout: 120_000 },
  async () => {
    await Promise.all([
      withFixture(async ({ explore, labels }) => {
        const first = explore("a", 9, {
          barriers: ["final-save"],
          budgetMs: BUDGET_MS,
        });
        await first.reached("final-save");
        assert.equal((await labels()).includes(LABEL), true);
        // A pause that let the budget run would end the removal as unknown and leave the label (#764).
        await delay(BUDGET_MS + 500);
        await first.release("final-save");
        const finished = await first.done;
        assert.equal(finished.code, 0, finished.stderr);
        assert.deepEqual(await labels(), ["bug"]);
      }),
      // The child runs on the short budget, so the pause above does outlast it.
      withFixture(async ({ explore }) => {
        const stalled = await explore("s", 9, {
          budgetMs: BUDGET_MS,
          stallLabelAdd: true,
        }).done;
        assert.equal(stalled.code, 0, stalled.stderr);
        assert.match(
          stalled.stderr,
          new RegExp(`synchronization exceeded ${BUDGET_MS} ms`, "u"),
        );
      }),
    ]);
  },
);

test(
  "an unmanaged same-issue investigation overlaps and outlives canonical label removal, with no label effects",
  { timeout: 120_000 },
  () =>
    withFixture(async ({ root, explore, labels, calls }) => {
      const managed = explore("a", 9, { barriers: ["accepted"] });
      await managed.reached("accepted");
      const unmanaged = explore("u", 9, {
        barriers: ["runner-close"],
        stateDir: join(root, "alternate"),
      });
      await unmanaged.reached("runner-close");
      assert.equal((await labels()).includes(LABEL), true);

      await managed.release("accepted");
      assert.equal((await managed.done).code, 0);
      // The canonical label is gone while the unmanaged investigation is still running.
      assert.deepEqual(await labels(), ["bug"]);
      assert.equal(
        (await calls()).some(
          (line) => line.startsWith("u ") && !line.includes("comment"),
        ),
        false,
      );
      await unmanaged.release("runner-close");
      const finished = await unmanaged.done;
      assert.equal(finished.code, 0, finished.stderr);
      assert.match(finished.stderr, /skipped \(alternate-state-directory/u);
      assert.deepEqual(await labels(), ["bug"]);
    }),
);

test(
  "a killed accepted Explore strands its lease; clearing it does not resolve it, and explicit abandonment does without touching the label",
  { timeout: 120_000 },
  () =>
    withFixture(
      async ({
        canonical,
        explore,
        abandon,
        engine,
        labels,
        exploreRecord,
      }) => {
        const doomed = explore("doomed", 9, { barriers: ["accepted"] });
        await doomed.reached("accepted");
        doomed.proc.kill("SIGKILL");
        await doomed.done;
        const taskId = (await exploreRecord()).taskId;
        assert.equal((await labels()).includes(LABEL), true);

        // The stranded lease refuses abandonment, and nothing clears it.
        const refused = await (await abandon("leased-abandon", taskId)).done;
        assert.equal(refused.code, 1);
        assert.match(refused.stderr, /single-active-task lease/u);
        const [stranding, ...others] = await listLeases(canonical);
        assert.ok(stranding && others.length === 0);

        // Manual clearance does not resolve it: managed admission refuses the unresolved record.
        await rm(stranding.path);
        assert.match(
          (await engine("blocked", 8).done).stderr,
          /Explore record without trustworthy final-end evidence/u,
        );
        assert.equal((await labels()).includes(LABEL), true);

        // Abandonment leaves the label; the operator removes it in GitHub afterwards.
        const retired = await (await abandon("retire", taskId)).done;
        assert.equal(retired.code, 0, retired.stderr);
        assert.equal((await labels()).includes(LABEL), true);
        const record = await exploreRecord();
        assert.equal(record.terminationReason, "interrupted");
        assert.equal(record.finalEndedAt, undefined);

        // New managed work is admitted once the abandoned record is resolved.
        const next = await explore("next", 9).done;
        assert.equal(next.code, 0, next.stderr);
      },
    ),
);
