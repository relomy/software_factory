// Explore activity at the coordinator lifecycle/command seam: the production CLI over real temporary Git
// repositories with an injected GitHub seam, fake label tracker and scripted phase runner. Never a model, GitHub or
// the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { exploreFinalEnded } from "./saved-record-end.ts";
import { report } from "./fixtures/explore.ts";
import {
  fakeTracker,
  gitConfig,
  operations,
  withExploreFixture,
  type ExploreActivityFixture,
  type SavedExplore,
  type SeamOptions,
} from "./explore-activity-typed-fixtures.ts";

interface ReadinessSeen {
  atReference: number;
  beforeReady: number;
  recordBeforeReady: SavedExplore;
  afterReady: string[];
}

test("a runner that reports readiness is accepted only when it announces the first turn, and once", () =>
  withExploreFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const seen = {} as ReadinessSeen;
    const seams = fixture.seams({
      tracker,
      reportsReadiness: true,
      githubOverrides: {
        async getReference() {
          seen.atReference = tracker.calls.length;
          return { title: "linked" };
        },
      },
      run: async (_phase, context) => {
        seen.beforeReady = tracker.calls.length;
        seen.recordBeforeReady = await fixture.savedExplore();
        await context.readyForFirstTurn();
        await context.readyForFirstTurn();
        seen.afterReady = operations(tracker);
        return report;
      },
    });
    seams.github.getIssue = async () => ({
      number: 9,
      title: "Parser",
      body: "See https://github.com/owner/project/issues/3",
      comments: 0,
      user: { login: "operator" },
      author_association: "OWNER",
    });
    const out = await fixture.run(fixture.args(), seams.dependencies);
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.equal(seen.atReference, 0);
    assert.equal(seen.beforeReady, 0);
    assert.equal(seen.recordBeforeReady.activity, undefined);
    assert.deepEqual(seen.afterReady, ["read", "add", "read", "read"]);
    assert.equal(operations(tracker).filter((x) => x === "add").length, 1);
    assert.equal(operations(tracker).filter((x) => x === "remove").length, 1);
    assert.deepEqual(tracker.labels, ["bug"]);
  }));

type PreWorkScript = SeamOptions & {
  prepare?: (fixture: ExploreActivityFixture) => string;
};

const PRE_WORK_FAILURES: [string, string, RegExp, PreWorkScript][] = [
  [
    "missing generated hooks",
    "repository-initialization-failure",
    /npm run setup/u,
    {
      prepare: (fixture) =>
        gitConfig(fixture, "config", "core.hooksPath", ".husky/_"),
    },
  ],
  [
    "another repository-initialization failure",
    "repository-initialization-failure",
    /repository-relative hooks/u,
    {
      prepare: (fixture) =>
        gitConfig(fixture, "config", "core.hooksPath", "/nonexistent-hooks"),
    },
  ],
  [
    "an issue fetch failure",
    "context-loading-failure",
    /issue unreadable/u,
    {
      githubOverrides: {
        getIssue: async () => {
          throw new Error("issue unreadable");
        },
      },
    },
  ],
  [
    "a comment fetch failure",
    "context-loading-failure",
    /comments unreadable/u,
    {
      githubOverrides: {
        listComments: async () => {
          throw new Error("comments unreadable");
        },
      },
    },
  ],
  [
    "an incomplete discussion",
    "context-loading-failure",
    /Complete originating discussion could not be loaded/u,
    {
      githubOverrides: {
        getIssue: async () => ({
          number: 9,
          title: "Parser",
          body: "Question",
          comments: 2,
          user: { login: "operator" },
          author_association: "OWNER",
        }),
      },
    },
  ],
  [
    "an oversized context",
    "context-loading-failure",
    /exceeds Explore's/u,
    {
      githubOverrides: {
        getIssue: async () => ({
          number: 9,
          title: "Parser",
          body: "x".repeat(1024 * 1024),
          comments: 0,
          user: { login: "operator" },
          author_association: "OWNER",
        }),
      },
    },
  ],
  [
    "runner creation",
    "execution-failure",
    /runner unavailable/u,
    { runnerFailure: new Error("runner unavailable") },
  ],
  [
    "a sandbox probe or API-key preflight failure",
    "execution-failure",
    /preflight rejected/u,
    {
      reportsReadiness: true,
      run: async () => {
        throw new Error("preflight rejected");
      },
    },
  ],
];

for (const [name, termination, message, script] of PRE_WORK_FAILURES) {
  test(`${name} before the first turn adds only agent:needs-attention and still ends failed`, () =>
    withExploreFixture(async (fixture) => {
      script.prepare?.(fixture);
      const tracker = fakeTracker({ labels: ["bug"] });
      const { prepare: _prepare, ...seamOptions } = script;
      const seams = fixture.seams({ tracker, ...seamOptions });
      const out = await fixture.run(fixture.args(), seams.dependencies);
      assert.equal(out.code, 1, out.err.join("\n"));
      assert.deepEqual(operations(tracker), ["read", "add", "read"]);
      assert.deepEqual(tracker.labels, ["bug", "agent:needs-attention"]);
      const state = await fixture.savedExplore();
      assert.equal(state.terminationReason, termination);
      assert.match(JSON.stringify(state.errors ?? state.error ?? ""), message);
      assert.equal(state.activity, undefined);
      assert.equal(exploreFinalEnded(state), true);
    }));
}
