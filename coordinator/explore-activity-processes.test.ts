// Lease and activity behavior across two actual coordinator processes for Explore, paused by deterministic file
// barriers at accepted investigation, the early outcome save, runner close, the final-end save and final label
// synchronization. Engine, Explore, publication and repair contenders. No live model, GitHub or sleeps.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { exists, LABEL } from "./activity-process-fixture.ts";
import { withFixture } from "./explore-activity-process-fixture.ts";
import { fields } from "./shape-parsers.ts";

for (const point of [
  "accepted",
  "early-save",
  "runner-close",
  "final-save",
  "final-sync",
]) {
  test(
    `engine, Explore, publication and repair contenders fail promptly while an Explore is paused at ${point}, then proceed after release`,
    { timeout: 120_000 },
    () =>
      withFixture(
        async ({
          canonical,
          alias,
          explore,
          publish,
          repair,
          engine,
          labels,
          calls,
          exploreRecord,
        }) => {
          const first = explore("a", 9, { barriers: [point] });
          await first.reached(point);
          // The lease is held through cleanup, the final-end save and the final synchronization.
          assert.equal(await exists(join(canonical, "active-task.lock")), true);
          assert.equal((await labels()).includes(LABEL), true);
          const runId = (await exploreRecord()).taskId;

          const contenders = [
            explore("b0", 9),
            explore("b1", 9, { stateDir: alias }),
            publish("b2", runId),
            repair("b3", runId),
            engine("b4", 8),
          ];
          for (const contender of contenders) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
            const result = await contender.done;
            assert.notEqual(result.code, 0);
            assert.match(result.stderr, /single-active-task lease/u);
          }
          assert.equal((await labels()).includes(LABEL), true);
          // Refused commands made no label call.
          assert.equal(
            (await calls()).some(
              (line) => line.startsWith("b") && !line.endsWith("writers")
            ),
            false
          );

          await first.release(point);
          const finished = await first.done;
          assert.equal(finished.code, 0, finished.stderr);
          assert.deepEqual(await labels(), ["bug"]);
          assert.equal(
            await exists(join(canonical, "active-task.lock")),
            false
          );

          // Released: the same commands now proceed.
          const record = await exploreRecord();
          assert.equal(typeof record.finalEndedAt, "string");
          for (const start of [
            () => publish("c0", runId),
            () => repair("c1", runId),
            () => explore("c2", 9),
          ]) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
            const result = await start().done;
            assert.equal(result.code, 0, result.stderr);
          }
          assert.deepEqual(await labels(), ["bug"]);
        }
      )
  );
}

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
          (line) => line.startsWith("u ") && !line.includes("comment")
        ),
        false
      );
      await unmanaged.release("runner-close");
      const finished = await unmanaged.done;
      assert.equal(finished.code, 0, finished.stderr);
      assert.match(finished.stderr, /skipped \(alternate-state-directory/u);
      assert.deepEqual(await labels(), ["bug"]);
    })
);

test(
  "a killed accepted Explore strands its lease; clearing it does not resolve it, explicit abandonment does, and a separate repair converges",
  { timeout: 120_000 },
  () =>
    withFixture(
      async ({
        canonical,
        explore,
        repair,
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

        // The stranded lease refuses repair and abandonment alike, and nothing clears it.
        for (const refused of [
          await repair("leased-repair", taskId).done,
          await (await abandon("leased-abandon", taskId)).done,
        ]) {
          assert.equal(refused.code, 1);
          assert.match(refused.stderr, /single-active-task lease/u);
        }
        assert.equal(await exists(join(canonical, "active-task.lock")), true);

        // Manual clearance does not resolve it: repair and managed admission refuse the unresolved record.
        await rm(join(canonical, "active-task.lock"));
        assert.match(
          (await repair("unresolved", taskId).done).stderr,
          /without trustworthy final-end evidence/u
        );
        assert.match(
          (await engine("blocked", 8).done).stderr,
          /Explore record without trustworthy final-end evidence/u
        );
        assert.equal((await labels()).includes(LABEL), true);

        // Abandonment alone leaves the label; the repair is a separate, later request.
        const retired = await (await abandon("retire", taskId)).done;
        assert.equal(retired.code, 0, retired.stderr);
        assert.equal((await labels()).includes(LABEL), true);
        const record = await exploreRecord();
        assert.equal(record.terminationReason, "interrupted");
        assert.equal(record.finalEndedAt, undefined);

        const converged = await repair("converge", taskId).done;
        assert.equal(converged.code, 0, converged.stderr);
        assert.equal(
          fields(JSON.parse(converged.stdout), "repair summary").status,
          "confirmed"
        );
        assert.deepEqual(await labels(), ["bug"]);
        const after = await exploreRecord();
        assert.equal(after.events.at(-1)?.basis, "operator-abandonment");
        assert.equal(after.finalEndedAt, undefined);

        // New managed work is admitted once the abandoned record is resolved.
        const next = await explore("next", 9).done;
        assert.equal(next.code, 0, next.stderr);
      }
    )
);
