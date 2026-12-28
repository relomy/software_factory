// A SIGINT or SIGTERM that reaches Explore after it took its lease and before its investigation starts: the handlers
// are already installed, so the run ends through its own cleanup and leaves no lease and no `agent:in-progress` label.
// A signal while the run waits for a lease that `prune` holds ends that wait: it has no lease to release and starts
// nothing.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  acquireLease,
  listLeases,
  PRUNE_LEASE_OWNER,
  releaseLease,
} from "./lease.ts";
import {
  fakeTracker,
  withExploreFixture,
} from "./explore-activity-typed-fixtures.ts";

const handlers = () => [
  process.listenerCount("SIGINT"),
  process.listenerCount("SIGTERM"),
];

for (const signal of ["SIGINT", "SIGTERM"] as const)
  for (const during of ["read", "add"] as const)
    test(`a ${signal} during admission (at the first ${during}) releases the lease, leaves no agent:in-progress label and removes the handlers`, () =>
      withExploreFixture(async (fixture) => {
        const baseline = handlers();
        let raised = false;
        let started = false;
        const tracker = fakeTracker({
          labels: ["bug"],
          observe: (operation) => {
            if (operation === during && !raised) {
              raised = true;
              process.emit(signal);
            }
            return Promise.resolve();
          },
        });
        const seams = fixture.seams({
          tracker,
          run: () => {
            started = true;
            return Promise.resolve({});
          },
        });
        const out = await fixture.run(fixture.args(), seams.dependencies);
        assert.equal(raised, true);
        assert.equal(started, false, "the investigation never started");
        assert.notEqual(out.code, 0);
        assert.deepEqual(await listLeases(fixture.canonical), []);
        assert.equal(tracker.labels.includes("agent:in-progress"), false);
        assert.deepEqual(handlers(), baseline);
      }));

// Explore's handlers are installed before it takes its lease, so a signal reaches them while it waits for a lease that
// `prune` holds: the wait must end with it and not run on for its ten minutes.
for (const signal of ["SIGINT", "SIGTERM"] as const)
  test(`a ${signal} while Explore waits for a lease that prune holds ends the wait`, () =>
    withExploreFixture(async (fixture) => {
      const baseline = handlers();
      const prune = await acquireLease(fixture.canonical, PRUNE_LEASE_OWNER);
      let giveUp: NodeJS.Timeout | undefined;
      try {
        let started = false;
        const tracker = fakeTracker({ labels: ["bug"] });
        const seams = fixture.seams({
          tracker,
          run: () => {
            started = true;
            return Promise.resolve({});
          },
        });
        const running = fixture.run(fixture.args(), seams.dependencies, {
          rejects: true,
        });
        // The handlers are on the process once the run is about to take its lease.
        while (
          process.listenerCount(signal) ===
          baseline[signal === "SIGINT" ? 0 : 1]
        )
          // oxlint-disable-next-line eslint/no-await-in-loop -- Poll after each pause until the run has installed its handlers.
          await delay(10);
        await delay(100);
        process.emit(signal);
        const outcome = await Promise.race([
          running,
          new Promise<"waiting">((resolve) => {
            giveUp = setTimeout(resolve, 5000, "waiting");
          }),
        ]);
        if (outcome === "waiting")
          assert.fail("the run kept waiting for the lease");
        assert.match(String(outcome.thrown), /Explore interrupted/u);
        assert.equal(started, false);
        assert.equal(tracker.labels.includes("agent:in-progress"), false);
        assert.deepEqual(handlers(), baseline);
      } finally {
        clearTimeout(giveUp);
        await releaseLease(prune, PRUNE_LEASE_OWNER);
      }
    }));
