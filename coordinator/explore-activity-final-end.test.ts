// Explore activity at the coordinator lifecycle/command seam: the production CLI over real temporary Git
// repositories with an injected GitHub seam, fake label tracker and scripted phase runner. Never a model, GitHub or
// the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { acquireLease, releaseLease } from "./lease.ts";
import { runExploreCommand } from "./explore.ts";
import { exploreFinalEnded } from "./saved-record-end.ts";
import { EXPLORE_SOURCE, LABEL } from "./explore-activity-fixtures.ts";
import {
  fakeTracker,
  gitConfig,
  operations,
  withExploreFixture,
} from "./explore-activity-typed-fixtures.ts";

test("the missing-hooks error names the fix and the source checkout", () =>
  withExploreFixture(async (fixture) => {
    gitConfig(fixture, "config", "core.hooksPath", ".husky/_");
    const out = await fixture.run(fixture.args(), fixture.seams().dependencies);
    assert.equal(out.code, 1);
    const text = JSON.stringify(await fixture.savedExplore());
    assert.ok(text.includes(`npm run setup\` in ${fixture.source}`), text);
  }));

test("the deadline path ends with final-end evidence before the label is removed", () =>
  withExploreFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const seams = fixture.seams({
      tracker,
      run: () => new Promise(() => {}),
    });
    const real = global.setTimeout;
    // Expire the 30-minute deadline immediately; every other timer (budgets, publication window) is untouched.
    global.setTimeout = ((
      callback: () => void,
      delay: number | undefined,
      ...rest: unknown[]
    ) =>
      real(
        callback,
        delay === 30 * 60_000 ? 5 : delay,
        ...rest,
      )) as typeof setTimeout;
    let out;
    try {
      out = await fixture.run(fixture.args(), seams.dependencies);
    } finally {
      global.setTimeout = real;
    }
    assert.equal(out.code, 1);
    const state = await fixture.savedExplore();
    assert.equal(state.terminationReason, "deadline");
    assert.equal(exploreFinalEnded(state), true);
    assert.deepEqual(tracker.labels, ["bug", "agent:needs-attention"]);
  }));

test("a failed authoritative final save permits no removal, keeps the attempt, and still releases the lease", () =>
  withExploreFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const seams = fixture.seams({ tracker });
    const { saveRecordAtomically } = await import("./save-record.ts");
    const saveRecord = async (path: string, contents: string) => {
      if (contents.includes("finalEndedAt")) throw new Error("disk full");
      return saveRecordAtomically(path, contents);
    };
    const out = await fixture.run(
      fixture.args().slice(1),
      { ...seams.dependencies, saveRecord },
      { rejects: true, call: runExploreCommand },
    );
    assert.match(out.thrown.message, /disk full/u);
    assert.equal(operations(tracker).includes("remove"), false);
    assert.deepEqual(tracker.labels, ["bug", LABEL]);
    const state = await fixture.savedExplore();
    assert.equal(exploreFinalEnded(state), false);
    // The lease was released: another command can take it.
    const lease = await acquireLease(fixture.canonical, "next");
    await releaseLease(lease, "next");
  }));

test("a fallible setup step after lease acquisition releases the lease and adds only agent:needs-attention", () =>
  withExploreFixture(async (fixture) => {
    // The runtime directory cannot be created because its parent is a file.
    await writeFile(join(fixture.canonical, "runtime"), "not a directory");
    const tracker = fakeTracker({ labels: ["bug"] });
    const seams = fixture.seams({ tracker });
    const out = await fixture.run(fixture.args(), seams.dependencies, {
      rejects: true,
    });
    assert.ok(out.thrown);
    // The run never started, so it leaves the one label a run that fails before acceptance leaves, and no other.
    assert.deepEqual(operations(tracker), ["add"]);
    assert.deepEqual(tracker.labels, ["bug", "agent:needs-attention"]);
    assert.equal(seams.phaseRunners.length, 0);
    const lease = await acquireLease(fixture.canonical, "next");
    await releaseLease(lease, "next");
  }));

test("the fixture runner and an alternate directory save a visible skip and still publish", () =>
  withExploreFixture(async (fixture) => {
    for (const [extra, reason, directory] of [
      [["--runner", "fixture"], "fixture", fixture.canonical],
      [
        ["--state-dir", fixture.alternate],
        "alternate-state-directory",
        fixture.alternate,
      ],
    ] as const) {
      const tracker = fakeTracker({ labels: ["bug"] });
      const seams = fixture.seams({ tracker });
      const args = fixture.args().concat(extra);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const out = await fixture.run(args, seams.dependencies);
      assert.equal(out.code, 0, out.err.join("\n"));
      assert.deepEqual(tracker.calls, []);
      assert.match(out.err.join("\n"), new RegExp(`skipped \\(${reason}`, "u"));
      assert.equal(seams.published.length, 1);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const state = await fixture.savedExplore(directory);
      assert.equal(state.activity!.policy, "skipped");
      assert.equal(state.activity!.skipReason, reason);
      assert.deepEqual(state.sourceAssociation, EXPLORE_SOURCE);
      assert.equal(exploreFinalEnded(state), true);
    }
  }));

test("a physical alias of the canonical directory is managed", () =>
  withExploreFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const seams = fixture.seams({ tracker });
    const out = await fixture.run(
      fixture.args(["--state-dir", fixture.alias]),
      seams.dependencies,
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.equal(operations(tracker).includes("add"), true);
    assert.equal(operations(tracker).includes("remove"), true);
  }));

test("failing label calls change neither the investigation outcome, the publication nor the exit code", () =>
  withExploreFixture(async (fixture) => {
    const control = fixture.seams({ tracker: fakeTracker() });
    const controlOut = await fixture.run(
      fixture.args(["--state-dir", fixture.alternate]),
      control.dependencies,
    );
    const controlState = await fixture.savedExplore(fixture.alternate);
    const failing = () => {
      throw new Error("GitHub unavailable");
    };
    const tracker = fakeTracker({
      labels: ["bug"],
      hooks: { read: failing, add: failing, remove: failing },
    });
    const seams = fixture.seams({ tracker });
    const out = await fixture.run(fixture.args(), seams.dependencies);
    assert.equal(out.code, controlOut.code);
    const state = await fixture.savedExplore();
    for (const key of ["investigationOutcome", "terminationReason", "history"])
      assert.deepEqual(state[key], controlState[key], key);
    assert.equal(state.publication!.status, "published");
    assert.match(
      out.err.join("\n"),
      /Activity label agent:in-progress on issue owner\/project#9 add (failed|unknown)/u,
    );
    assert.equal(exploreFinalEnded(state), true);
  }));
