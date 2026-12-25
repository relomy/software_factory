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
  operations,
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

test("an Explore whose setup fails after admission, before its investigation, adds agent:needs-attention once", () =>
  withExploreFixture(async (fixture) => {
    // The run's directories are made under `runtime`; a file there fails the setup after the managed admission passed.
    await writeFile(join(fixture.canonical, "runtime"), "not a directory");
    const tracker = fakeTracker({ labels: ["bug"] });
    const seams = fixture.seams({ tracker });
    const out = await fixture.run(fixture.args(), seams.dependencies, {
      rejects: true,
    });
    assert.match(out.thrown.message, /ENOTDIR|runtime/u);
    assert.deepEqual(tracker.labels, ["bug", ATTENTION]);
    // One label write, and no acceptance, so no `agent:in-progress` came first.
    assert.deepEqual(operations(tracker), ["add"]);
    assert.equal(seams.phaseRunners.length, 0);
  }));

test("an Explore that fails to start with writers that cannot open logs the manual repair and keeps its error", () =>
  withExploreFixture(async (fixture) => {
    fixture.git(fixture.source, "symbolic-ref", "HEAD", "refs/heads/missing");
    const tracker = fakeTracker({ labels: ["bug"] });
    const seams = fixture.seams({ tracker });
    const out = await fixture.run(
      fixture.args(),
      {
        ...seams.dependencies,
        createExploreGithub: async () => {
          throw new Error("writers cannot open");
        },
      },
      { rejects: true },
    );
    assert.match(out.thrown.message, /rev-parse|HEAD|git/iu);
    assert.deepEqual(out.err, [
      "Could not add the agent:needs-attention label to issue #9; add it in GitHub by hand",
    ]);
    assert.deepEqual(tracker.labels, ["bug"]);
  }));

test("an Explore that fails to start in a state directory that is not the canonical one adds no label", () =>
  withExploreFixture(async (fixture) => {
    fixture.git(fixture.source, "symbolic-ref", "HEAD", "refs/heads/missing");
    const tracker = fakeTracker({ labels: ["bug"] });
    const seams = fixture.seams({ tracker });
    await fixture.run(
      fixture.args(["--state-dir", fixture.alternate]),
      seams.dependencies,
      { rejects: true },
    );
    assert.deepEqual(tracker.calls, []);
  }));

test("a fixture-runner Explore that fails to start adds no label", () =>
  withExploreFixture(async (fixture) => {
    fixture.git(fixture.source, "symbolic-ref", "HEAD", "refs/heads/missing");
    const tracker = fakeTracker({ labels: ["bug"] });
    const seams = fixture.seams({ tracker });
    await fixture.run(
      fixture.args(["--runner", "fixture"]),
      seams.dependencies,
      { rejects: true },
    );
    assert.deepEqual(tracker.calls, []);
  }));

test("an Explore that fails to start while another run holds the lease leaves that run's labels", () =>
  withExploreFixture(async (fixture) => {
    fixture.git(fixture.source, "symbolic-ref", "HEAD", "refs/heads/missing");
    await writeFile(join(fixture.canonical, "active-task.lock"), "{}");
    const tracker = fakeTracker({ labels: ["bug", "agent:in-progress"] });
    const seams = fixture.seams({ tracker });
    const out = await fixture.run(fixture.args(), seams.dependencies, {
      rejects: true,
    });
    assert.match(out.thrown.message, /rev-parse|HEAD|git/iu);
    assert.deepEqual(tracker.calls, []);
  }));

test("an Explore with a flag the model selection refuses adds no label", () =>
  withExploreFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const seams = fixture.seams({ tracker });
    const out = await fixture.run(
      fixture.args(["--provider", "bogus"]),
      seams.dependencies,
      { rejects: true },
    );
    assert.match(out.thrown.message, /Unknown provider: bogus/u);
    assert.deepEqual(tracker.calls, []);
  }));
