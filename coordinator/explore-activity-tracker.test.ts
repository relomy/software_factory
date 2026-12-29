// Explore activity at the coordinator lifecycle/command seam: the production CLI over real temporary Git
// repositories with an injected GitHub seam, fake label tracker and scripted phase runner. Never a model, GitHub or
// the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runExploreCommand } from "./explore.ts";
import { exploreFinalEnded } from "./saved-record-end.ts";
import {
  fakeTracker,
  operations,
  withExploreFixture,
} from "./explore-activity-typed-fixtures.ts";

test("a tracker construction failure and an unsaved acceptance each leave the investigation, report and exit code unchanged", () =>
  withExploreFixture(async (fixture) => {
    // Construction: the first tracker build fails, later ones work.
    {
      const tracker = fakeTracker({ labels: ["bug"] });
      const seams = fixture.seams({ tracker });
      let builds = 0;
      const dependencies = {
        ...seams.dependencies,
        createExploreGithub: async () => {
          builds += 1;
          // The first build serves context loading; the second is the label transport built at acceptance.
          if (builds === 2) throw new Error("credential lookup failed");
          return seams.github;
        },
      };
      const out = await fixture.run(fixture.args(), dependencies);
      assert.equal(out.code, 0, out.err.join("\n"));
      assert.match(out.err.join("\n"), /add failed: credential lookup failed/u);
      assert.equal(seams.published.length, 1);
      assert.equal(operations(tracker).includes("add"), false);
      const state = await fixture.savedExplore();
      assert.equal(state.terminationReason, "normal");
      assert.equal(exploreFinalEnded(state), true);
      await rm(join(fixture.canonical, `${state.taskId}.json`));
    }
    // Acceptance: the first save fails, so no label attempt follows it and nothing is later removed.
    {
      const tracker = fakeTracker({ labels: ["bug"] });
      const seams = fixture.seams({ tracker });
      const { saveRecordAtomically } = await import("./save-record.ts");
      let saves = 0;
      const saveRecord = async (path: string, contents: string) => {
        saves += 1;
        if (saves === 1) throw new Error("disk full");
        return saveRecordAtomically(path, contents);
      };
      const out = await fixture.run(
        fixture.args().slice(1),
        { ...seams.dependencies, saveRecord },
        { call: runExploreCommand },
      );
      assert.equal(out.code, 0, out.err.join("\n"));
      assert.match(
        out.err.join("\n"),
        /not added: acceptance could not be saved/u,
      );
      assert.deepEqual(tracker.calls, []);
      assert.equal(seams.published.length, 1);
    }
  }));

test("saved-report publication retry neither starts nor adds activity", () =>
  withExploreFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    let fail = true;
    const seams = fixture.seams({
      tracker,
      createComment: async () => {
        if (fail) throw new Error("GitHub unavailable");
      },
    });
    const first = await fixture.run(fixture.args(), seams.dependencies);
    assert.equal(first.code, 1);
    const before = await fixture.savedExplore();
    const callsBefore = tracker.calls.length;
    fail = false;
    const retry = await fixture.run(
      [
        "explore",
        "publish",
        "--repo",
        fixture.source,
        "--issue",
        "9",
        "--run-id",
        before.runId,
      ],
      seams.dependencies,
    );
    assert.equal(retry.code, 0, retry.err.join("\n"));
    const after = await fixture.savedExplore();
    assert.equal(after.publication!.status, "published");
    assert.equal(tracker.calls.length, callsBefore);
    assert.equal(after.activity!.attempt, before.activity!.attempt);
    assert.equal(seams.phaseRunners.length, 1);
  }));
