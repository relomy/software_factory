// Lease and activity behavior across two actual coordinator processes, paused by deterministic file barriers at
// accepted execution, terminal save, runner close and final synchronization. No live model, GitHub or sleeps.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { LABEL, exists, withFixture } from "./activity-process-fixture.ts";

for (const point of [
  "accepted",
  "terminal-save",
  "runner-close",
  "final-sync",
]) {
  test(
    `a second engine command through canonical aliases fails promptly while the first is paused at ${point}, then succeeds after release`,
    { timeout: 120_000 },
    () =>
      withFixture(async ({ canonical, aliases, start, labels, calls }) => {
        const first = start("a", 7, { barriers: [point] });
        await first.reached(point);
        // The lease is held through cleanup and the final synchronization.
        assert.equal(await exists(join(canonical, "active-task.lock")), true);
        assert.equal((await labels()).includes(LABEL), true);

        for (const [index, alias] of [undefined, ...aliases].entries()) {
          const second = start(`b${index}`, 8 + index, { stateDir: alias });
          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          const result = await second.done;
          assert.notEqual(result.code, 0);
          assert.match(result.stderr, /single-active-task lease/);
        }
        assert.equal((await labels()).includes(LABEL), true);
        // The refused commands made no label call (their writers are built before the lease, as before).
        assert.equal(
          (await calls()).some(
            (line) => line.startsWith("b") && !line.endsWith("writers"),
          ),
          false,
        );

        await first.release(point);
        const finished = await first.done;
        assert.equal(finished.code, 0, finished.stderr);
        assert.deepEqual(await labels(), ["bug"]);
        assert.equal(await exists(join(canonical, "active-task.lock")), false);

        const later = await start("c", 9).done;
        assert.equal(later.code, 0, later.stderr);
        assert.deepEqual(await labels(), ["bug"]);
      }),
  );
}

test(
  "an unmanaged same-issue run executes concurrently and finishes after canonical label removal, with no label effects",
  { timeout: 120_000 },
  () =>
    withFixture(async ({ root, start, labels, calls }) => {
      const managed = start("a", 7, { barriers: ["accepted"] });
      await managed.reached("accepted");
      const unmanaged = start("u", 7, {
        barriers: ["runner-close"],
        stateDir: join(root, "alternate"),
      });
      await unmanaged.reached("runner-close");
      assert.equal((await labels()).includes(LABEL), true);

      await managed.release("accepted");
      assert.equal((await managed.done).code, 0);
      assert.deepEqual(await labels(), ["bug"]);

      // Still running after the canonical label ended.
      await unmanaged.release("runner-close");
      const result = await unmanaged.done;
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /skipped \(alternate-state-directory/);
      assert.equal(
        (await calls()).some(
          (line) => line.startsWith("u ") && !line.endsWith("writers"),
        ),
        false,
      );
    }),
);
