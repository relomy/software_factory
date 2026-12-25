// Explore activity at the coordinator lifecycle/command seam: the production CLI over real temporary Git
// repositories with an injected GitHub seam, fake label tracker and scripted phase runner. Never a model, GitHub or
// the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { exploreFinalEnded } from "./activity.ts";
import { EXPLORE_SOURCE } from "./explore-activity-fixtures.ts";
import {
  fakeTracker,
  operations,
  withExploreFixture,
  type SavedExplore,
  type SeamOptions,
} from "./explore-activity-typed-fixtures.ts";

const readRecord = async (directory: string) => {
  const name = (await readdir(directory)).find((item) =>
    /^explore-.*\.json$/u.test(item),
  );
  return JSON.parse(
    await readFile(join(directory, name!), "utf8"),
  ) as SavedExplore;
};

interface Observation {
  record: SavedExplore;
  closed: boolean;
}

interface Seen {
  add: Observation;
  remove: Observation;
  atClose: SavedExplore;
}

test("an accepted canonical investigation adds the label after durable acceptance and removes it only after cleanup, head capture and the atomic final-end save", () =>
  withExploreFixture(async (fixture) => {
    const seen = {} as Seen;
    let closed = false;
    const tracker = fakeTracker({
      labels: ["bug"],
      observe: async (operation) => {
        if (operation === "add" || operation === "remove")
          seen[operation] = {
            record: await readRecord(fixture.canonical),
            closed,
          };
      },
    });
    const seams = fixture.seams({
      tracker,
      async close() {
        // The normal checkpoint is saved by now, but it is not final cleanup evidence.
        seen.atClose = await readRecord(fixture.canonical);
        closed = true;
      },
    });
    const out = await fixture.run(fixture.args(), seams.dependencies);
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.deepEqual(operations(tracker), [
      "read",
      "add",
      "read",
      "read",
      "read",
      "remove",
      "read",
    ]);
    // Accepted lifecycle, association, attempt correlation and policy are durable before the add.
    const accepted = seen.add.record;
    assert.deepEqual(accepted.sourceAssociation, EXPLORE_SOURCE);
    assert.deepEqual(
      (accepted as { activityTarget?: unknown }).activityTarget,
      {
        repo: EXPLORE_SOURCE.repo,
        number: EXPLORE_SOURCE.issue,
        kind: "issue",
      },
    );
    assert.equal(accepted.terminationReason, null);
    assert.equal(accepted.activity!.policy, "enabled");
    assert.equal(accepted.events!.at(-1)!.type, "activity-attempt-started");
    assert.equal(accepted.events!.at(-1)!.attempt, accepted.activity!.attempt);
    assert.equal(exploreFinalEnded(accepted), false);
    // A normal checkpoint is saved but does not authorize removal.
    assert.equal(seen.atClose.terminationReason, "normal");
    assert.equal(seen.atClose.finalEndedAt, undefined);
    assert.equal(exploreFinalEnded(seen.atClose), false);
    // Removal follows runner close, retained-head capture and the final-end save.
    assert.equal(seen.remove.closed, true);
    assert.equal(typeof seen.remove.record.finalEndedAt, "string");
    assert.equal(exploreFinalEnded(seen.remove.record), true);
    assert.match(
      seen.remove.record.runRepository!.currentHead!,
      /^[0-9a-f]{40}$/u,
    );
    assert.deepEqual(tracker.labels, ["bug"]);
    const final = await fixture.savedExplore();
    assert.equal(final.activity!.sync!.status, "confirmed");
    assert.equal(final.investigationOutcome, "complete");
    assert.equal(final.publication!.status, "published");
  }));

type Script = SeamOptions & { getIssue?: () => Promise<never> };

const TERMINATIONS: [string, string, Script][] = [
  [
    "an investigation failure",
    "execution-failure",
    {
      run: async () => {
        throw new Error("runner exploded");
      },
    },
  ],
  [
    "a cleanup failure after a normal investigation",
    "execution-failure",
    {
      close: async () => {
        throw new Error("close failed");
      },
    },
  ],
  [
    "a publication failure",
    "normal",
    {
      createComment: async () => {
        throw new Error("GitHub unavailable");
      },
    },
  ],
  [
    "an interruption",
    "interrupted",
    {
      run: async () => {
        process.emit("SIGINT");
        return new Promise(() => {});
      },
    },
  ],
];

// An accepted Explore that ends with any other termination than a normal one needs the owner.
for (const [name, termination, script] of TERMINATIONS) {
  test(`${name} ends with final-end evidence, then removes the label, and keeps its termination and errors`, () =>
    withExploreFixture(async (fixture) => {
      const tracker = fakeTracker({ labels: ["bug"] });
      const seams = fixture.seams({ tracker, ...script });
      if (script.getIssue) seams.github.getIssue = script.getIssue;
      const out = await fixture.run(fixture.args(), seams.dependencies);
      assert.equal(out.code, 1);
      const state = await fixture.savedExplore();
      assert.equal(state.terminationReason, termination);
      assert.equal(exploreFinalEnded(state), true);
      assert.equal(operations(tracker).includes("remove"), true);
      assert.deepEqual(
        tracker.labels,
        termination === "normal" ? ["bug"] : ["bug", "agent:needs-attention"],
      );
      if (script.close) assert.match(state.cleanupError!, /close failed/u);
    }));
}
