// Repair lease contention across two actual coordinator processes, paused by deterministic file barriers (never a
// timing sleep as proof): repair against execution and against publication. No live model, GitHub or the real home
// directory.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  LABEL,
  exists,
  runChild,
  staleEnded,
  withFixture,
} from "./activity-repair-process-fixture.ts";

/** What `repair-activity` prints, as far as the tests read it. */
type ParseOutcome = (text: string) => { status: string };

test(
  "repair fails promptly while an execution holds the lease, then repairs once it is released",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { engine, repair, labels, canonical } = fixture;
      const running = engine("run", "task-r", { barriers: ["implementation"] });
      await running.reached("implementation");
      const first = await repair("early", "task-r").done;
      assert.equal(first.code, 1);
      assert.match(first.stderr, /single-active-task lease/);
      assert.equal((await labels()).includes(LABEL), true);

      await running.release("implementation");
      assert.equal((await running.done).code, 0);
      // The execution's own finalization already removed the label: repair is a verified no-op.
      const later = await repair("late", "task-r").done;
      assert.equal(later.code, 0, later.stderr);
      assert.equal(
        (JSON.parse as ParseOutcome)(later.stdout).status,
        "unchanged"
      );
      assert.deepEqual(await labels(), ["bug"]);
      assert.equal(await exists(join(canonical, "active-task.lock")), false);
    })
);

test(
  "a repair holding the lease makes a competing execution fail promptly, with no phase run",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { engine, repair, labels, calls } = fixture;
      await staleEnded(fixture, "task-a");
      const repairing = repair("fix", "task-a", { barriers: ["remove"] });
      await repairing.reached("remove");

      const competing = await engine("compete", "task-b").done;
      assert.notEqual(competing.code, 0);
      assert.match(competing.stderr, /single-active-task lease/);
      assert.equal(
        (await calls()).some((line) => line.startsWith("compete")),
        false
      );

      await repairing.release("remove");
      const result = await repairing.done;
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(await labels(), ["bug"]);
      assert.equal((await engine("after", "task-b").done).code, 0);
    })
);

test(
  "repair and publication contend for the same lease: repair fails promptly while a report is being published",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { start, repair, labels, source, root } = fixture;
      await staleEnded(fixture, "task-a");
      const publishing = start(
        "publish",
        runChild,
        [
          "run",
          "--issue",
          "9",
          "--repo",
          source,
          "--runner",
          "sandcastle",
          "--model",
          "m",
          "--codex-home",
          join(root, "codex-home"),
        ],
        { barriers: ["terminal-save"] }
      );
      // The direct run is refused while task-a's stale label is the only leftover; its record is ended, so it runs.
      await publishing.reached("terminal-save");
      const refused = await repair("fix", "task-a").done;
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /single-active-task lease/);

      await publishing.release("terminal-save");
      assert.equal((await publishing.done).code, 0);
      const converged = await repair("fix-later", "task-a").done;
      assert.equal(converged.code, 0, converged.stderr);
      assert.equal(
        (JSON.parse as ParseOutcome)(converged.stdout).status,
        "unchanged"
      );
      assert.deepEqual(await labels(), ["bug"]);
    })
);
