// An Explore that ends wanting the owner leaves `needs-decision` on its issue itself; any other verdict leaves neither
// label. Nothing the run does removes `needs-decision`. Same seams as the other Explore activity tests.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { fakeTracker as untypedFakeTracker } from "./activity-fixtures.ts";
import { report } from "./fixtures/explore.ts";
import {
  fakeTracker,
  withExploreFixture,
} from "./explore-activity-typed-fixtures.ts";

const DECISION = "needs-decision";
const ATTENTION = "agent:needs-attention";

const WANTING_THE_OWNER = ["needs-decision", "resolved", "stale"];
const OTHERS = ["easy-call", "needs-info", "blocked"];

for (const verdict of WANTING_THE_OWNER) {
  for (const triaged of [true, false]) {
    test(`verdict ${verdict} adds needs-decision ${triaged ? "beside" : "without"} needs-triage and leaves needs-triage alone`, () =>
      withExploreFixture(async (fixture) => {
        const labels = triaged ? ["bug", "needs-triage"] : ["bug"];
        const tracker = fakeTracker({ labels: [...labels] });
        const seams = fixture.seams({
          tracker,
          run: async () => ({ ...report, verdict }),
        });
        const out = await fixture.run(fixture.args(), seams.dependencies);
        assert.equal(out.code, 0, out.err.join("\n"));
        assert.deepEqual(tracker.labels, [...labels, DECISION]);
        const state = await fixture.savedExplore();
        assert.equal(
          (state.activity as { decisionSync?: { status?: string } })
            .decisionSync?.status,
          "confirmed",
        );
      }));
  }
}

for (const verdict of OTHERS) {
  test(`verdict ${verdict} leaves neither needs-decision nor agent:needs-attention`, () =>
    withExploreFixture(async (fixture) => {
      const tracker = fakeTracker({ labels: ["bug", "needs-triage"] });
      const seams = fixture.seams({
        tracker,
        run: async () => ({ ...report, verdict }),
      });
      const out = await fixture.run(fixture.args(), seams.dependencies);
      assert.equal(out.code, 0, out.err.join("\n"));
      assert.deepEqual(tracker.labels, ["bug", "needs-triage"]);
    }));
}

test("an issue that already has needs-decision is not an error and keeps it through a later Explore", () =>
  withExploreFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: [DECISION] });
    const first = fixture.seams({
      tracker,
      run: async () => ({ ...report, verdict: "needs-decision" }),
    });
    assert.equal(
      (await fixture.run(fixture.args(), first.dependencies)).code,
      0,
    );
    assert.deepEqual(tracker.labels, [DECISION]);
  }));

test("a clean Explore with another verdict does not remove a needs-decision a person has not", () =>
  withExploreFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: [DECISION] });
    const seams = fixture.seams({ tracker });
    assert.equal(
      (await fixture.run(fixture.args(), seams.dependencies)).code,
      0,
    );
    assert.deepEqual(tracker.labels, [DECISION]);
  }));

test("a clean Explore clears the agent:needs-attention an earlier run left", () =>
  withExploreFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: ["bug", ATTENTION] });
    const seams = fixture.seams({ tracker });
    assert.equal(
      (await fixture.run(fixture.args(), seams.dependencies)).code,
      0,
    );
    assert.deepEqual(tracker.labels, ["bug"]);
  }));

test("a failed needs-decision write warns with the manual repair and does not change the exit code", () =>
  withExploreFixture(async (fixture) => {
    const tracker = untypedFakeTracker({
      labels: ["bug"],
      hooks: {
        add: (request, labels) => {
          if (request.label === DECISION) throw new Error("HTTP status 403");
          labels.push(request.label!);
        },
      },
    });
    const seams = fixture.seams({
      tracker,
      run: async () => ({ ...report, verdict: "stale" }),
    });
    const out = await fixture.run(fixture.args(), seams.dependencies);
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.match(
      out.err.join("\n"),
      /Activity label needs-decision on issue owner\/project#9 add failed.*add the needs-decision label in GitHub/su,
    );
    assert.deepEqual(tracker.labels, ["bug"]);
  }));

for (const verdict of [...WANTING_THE_OWNER, ...OTHERS]) {
  test(`verdict ${verdict} whose report fails to publish leaves agent:needs-attention and no needs-decision`, () =>
    withExploreFixture(async (fixture) => {
      const tracker = fakeTracker({ labels: ["bug"] });
      const seams = fixture.seams({
        tracker,
        run: async () => ({ ...report, verdict }),
        createComment: async () => {
          throw new Error("HTTP 502");
        },
      });
      const out = await fixture.run(fixture.args(), seams.dependencies);
      assert.equal(out.code, 1);
      assert.deepEqual(tracker.labels, ["bug", ATTENTION]);
    }));
}
