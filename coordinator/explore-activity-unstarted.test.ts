// An Explore that fails before its investigation starts leaves `agent:needs-attention` on its issue, except when
// another run holds the lease. Same seams as the other Explore activity tests.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  fakeTracker,
  withExploreFixture,
} from "./explore-activity-typed-fixtures.ts";

const ATTENTION = "agent:needs-attention";

test("an Explore whose starting commit cannot be resolved adds agent:needs-attention", () =>
  withExploreFixture(async (fixture) => {
    fixture.git(fixture.source, "symbolic-ref", "HEAD", "refs/heads/missing");
    const tracker = fakeTracker({ labels: ["bug"] });
    const seams = fixture.seams({ tracker });
    const out = await fixture.run(fixture.args(), seams.dependencies, {
      rejects: true,
    });
    assert.match(out.thrown.message, /rev-parse|HEAD|git/iu);
    assert.deepEqual(tracker.labels, ["bug", ATTENTION]);
    assert.equal(seams.phaseRunners.length, 0);
  }));

test("an Explore that finds the lease held leaves the labels of the run that holds it", () =>
  withExploreFixture(async (fixture) => {
    await writeFile(join(fixture.canonical, "active-task.lock"), "{}");
    const tracker = fakeTracker({ labels: ["bug", "agent:in-progress"] });
    const seams = fixture.seams({ tracker });
    await fixture.run(fixture.args(), seams.dependencies, { rejects: true });
    assert.deepEqual(tracker.labels, ["bug", "agent:in-progress"]);
  }));
