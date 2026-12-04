// Repair after a killed accepted execution strands its lease, across actual coordinator processes paused by
// deterministic file barriers: manual clearance, supported resume, explicit abandonment, and old ended or abandoned A
// against crashed B. No live model, GitHub or the real home directory.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  LABEL,
  STALE,
  exists,
  staleEnded,
  withFixture,
} from "./activity-repair-process-fixture.ts";

/** What `repair-activity` prints, as far as the tests read it. */
type ParseOutcome = (text: string) => { status: string };

test(
  "a killed accepted execution strands its lease; clearing it by hand does not resolve unresolved work, a supported resume does",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { engine, resume, repair, labels, canonical } = fixture;
      const doomed = engine("doomed", "task-k", { barriers: ["checks"] });
      await doomed.reached("checks");
      doomed.proc.kill("SIGKILL");
      assert.equal((await doomed.done).signal, "SIGKILL");
      assert.equal(await exists(join(canonical, "active-task.lock")), true);
      assert.equal((await labels()).includes(LABEL), true);

      // The stranded lease refuses repair and is never cleared by it.
      const leased = await repair("leased", "task-k").done;
      assert.equal(leased.code, 1);
      assert.match(leased.stderr, /single-active-task lease/);
      assert.equal(await exists(join(canonical, "active-task.lock")), true);

      // Simulated operator inspection and manual clearance.
      await rm(join(canonical, "active-task.lock"));
      const unresolved = await repair("unresolved", "task-k").done;
      assert.equal(unresolved.code, 1);
      assert.match(unresolved.stderr, /has not ended/);
      // Unrelated managed admission is blocked by the same saved work.
      const blocked = await engine("blocked", "task-other").done;
      assert.notEqual(blocked.code, 0);
      assert.match(blocked.stderr, /unresolved running execution/);
      assert.equal((await labels()).includes(LABEL), true);

      // A supported recovery under existing guards ends the work safely; its own label removal fails.
      const resumed = await resume("resume", "task-k", STALE).done;
      assert.equal(resumed.code, 0, resumed.stderr);
      assert.equal((await fixture.saved("task-k")).status, "human-review");
      assert.equal((await labels()).includes(LABEL), true);

      const converged = await repair("converge", "task-k").done;
      assert.equal(converged.code, 0, converged.stderr);
      assert.equal(
        (JSON.parse as ParseOutcome)(converged.stdout).status,
        "confirmed"
      );
      assert.deepEqual(await labels(), ["bug"]);
    })
);

test(
  "old ended A cannot clear its label while B holds the lease or after B crashes and the lease is cleared by hand",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { engine, resume, repair, labels, canonical } = fixture;
      await staleEnded(fixture, "task-a");
      const newer = engine("b", "task-b", { barriers: ["checks"] });
      await newer.reached("checks");
      // B's lease exists: A's repair fails promptly and the label stays.
      const leased = await repair("a-leased", "task-a").done;
      assert.equal(leased.code, 1);
      assert.match(leased.stderr, /single-active-task lease/);

      newer.proc.kill("SIGKILL");
      await newer.done;
      await rm(join(canonical, "active-task.lock"));
      // B's persisted unresolved record still blocks the removal.
      const blocked = await repair("a-blocked", "task-a").done;
      assert.equal(blocked.code, 1);
      assert.match(
        blocked.stderr,
        /task-b.json is an unresolved running execution/
      );
      assert.equal((await labels()).includes(LABEL), true);

      // After B is supportedly ended, A's repair converges from current facts.
      assert.equal((await resume("b-resume", "task-b").done).code, 0);
      const converged = await repair("a-converge", "task-a").done;
      assert.equal(converged.code, 0, converged.stderr);
      assert.deepEqual(await labels(), ["bug"]);
    })
);

test(
  "crash, stranded lease, manual clearance, explicit abandonment, then a separately requested repair converges; abandonment never touches the label",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { engine, repair, abandon, labels, canonical, saved } = fixture;
      const doomed = engine("doomed", "task-k", { barriers: ["checks"] });
      await doomed.reached("checks");
      doomed.proc.kill("SIGKILL");
      await doomed.done;
      assert.equal((await labels()).includes(LABEL), true);

      // The stranded lease refuses both repair and abandonment, and neither clears it.
      for (const refused of [
        await repair("leased-repair", "task-k").done,
        await (await abandon("leased-abandon", "task-k")).done,
      ]) {
        assert.equal(refused.code, 1);
        assert.match(refused.stderr, /single-active-task lease/);
      }
      assert.equal(await exists(join(canonical, "active-task.lock")), true);

      // Manual clearance does not resolve the unresolved record: repair and managed admission still refuse.
      await rm(join(canonical, "active-task.lock"));
      assert.match(
        (await repair("unresolved", "task-k").done).stderr,
        /has not ended/
      );
      assert.match(
        (await engine("blocked", "task-other").done).stderr,
        /unresolved running execution/
      );

      // Explicit local abandonment: the label is untouched and nothing else is admitted or repaired by it.
      const retired = await (await abandon("retire", "task-k")).done;
      assert.equal(retired.code, 0, retired.stderr);
      assert.equal((await labels()).includes(LABEL), true);
      assert.equal((await saved("task-k")).status, "failed");
      assert.equal(await exists(join(canonical, "active-task.lock")), false);

      // A repair holding the lease makes a competing managed execution fail promptly, with no phase run.
      const repairing = repair("fix", "task-k", { barriers: ["remove"] });
      await repairing.reached("remove");
      const contender = await engine("compete", "task-other").done;
      assert.notEqual(contender.code, 0);
      assert.match(contender.stderr, /single-active-task lease/);
      await repairing.release("remove");
      const converged = await repairing.done;
      assert.equal(converged.code, 0, converged.stderr);
      assert.equal(
        (JSON.parse as ParseOutcome)(converged.stdout).status,
        "confirmed"
      );
      assert.deepEqual(await labels(), ["bug"]);
      const record = await saved("task-k");
      assert.equal(record.events.at(-1)!.basis, "operator-abandonment");

      // Alternate same-issue work and new managed admission both proceed afterwards.
      assert.equal((await engine("after", "task-other").done).code, 0);
    })
);

test(
  "old abandoned A cannot clear the label while B holds the lease or after B crashes; it converges once B is resolved",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { engine, repair, abandon, labels, canonical } = fixture;
      const first = engine("a", "task-a", { barriers: ["checks"] });
      await first.reached("checks");
      first.proc.kill("SIGKILL");
      await first.done;
      await rm(join(canonical, "active-task.lock"));
      assert.equal((await (await abandon("abandon-a", "task-a")).done).code, 0);

      const newer = engine("b", "task-b", { barriers: ["checks"] });
      await newer.reached("checks");
      const leased = await repair("a-leased", "task-a").done;
      assert.equal(leased.code, 1);
      assert.match(leased.stderr, /single-active-task lease/);

      newer.proc.kill("SIGKILL");
      await newer.done;
      await rm(join(canonical, "active-task.lock"));
      const blocked = await repair("a-blocked", "task-a").done;
      assert.equal(blocked.code, 1);
      assert.match(
        blocked.stderr,
        /task-b.json is an unresolved running execution/
      );
      assert.equal((await labels()).includes(LABEL), true);

      // Abandoning one record preserves the other: B stays unresolved until it is resolved on its own.
      assert.equal((await (await abandon("abandon-b", "task-b")).done).code, 0);
      const converged = await repair("a-converge", "task-a").done;
      assert.equal(converged.code, 0, converged.stderr);
      assert.deepEqual(await labels(), ["bug"]);
    })
);
