// A SIGINT or SIGTERM that reaches Explore after it took its lease and before its investigation starts: the handlers
// are already installed, so the run ends through its own cleanup and leaves no lease and no `agent:in-progress` label.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { listLeases } from "./lease.ts";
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
