// Explore activity at the coordinator lifecycle/command seam: the production CLI over real temporary Git
// repositories with an injected GitHub seam, fake label tracker and scripted phase runner. Never a model, GitHub or
// the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { acquireLease, releaseLease } from "./engine.mjs";
import { runExploreCommand } from "./explore.mjs";
import { exploreFinalEnded } from "./activity.mjs";
import { fakeTracker, operations } from "./activity-fixtures.mjs";
import {
  EXPLORE_SOURCE,
  LABEL,
  withExploreFixture,
} from "./explore-activity-fixtures.mjs";
import { report } from "./fixtures/explore.mjs";

const readRecord = async (directory) => {
  const name = (await readdir(directory)).find((item) =>
    /^explore-.*\.json$/u.test(item)
  );
  return JSON.parse(await readFile(join(directory, name), "utf8"));
};

test("an accepted canonical investigation adds the label after durable acceptance and removes it only after cleanup, head capture and the atomic final-end save", () =>
  withExploreFixture(async (fixture) => {
    const seen = {};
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
      "remove",
      "read",
    ]);
    // Accepted lifecycle, association, attempt correlation and policy are durable before the add.
    const accepted = seen.add.record;
    assert.deepEqual(accepted.sourceAssociation, EXPLORE_SOURCE);
    assert.equal(accepted.terminationReason, null);
    assert.equal(accepted.activity.policy, "enabled");
    assert.equal(accepted.events.at(-1).type, "activity-attempt-started");
    assert.equal(accepted.events.at(-1).attempt, accepted.activity.attempt);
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
      seen.remove.record.runRepository.currentHead,
      /^[0-9a-f]{40}$/u
    );
    assert.deepEqual(tracker.labels, ["bug"]);
    const final = await fixture.savedExplore();
    assert.equal(final.activity.sync.status, "confirmed");
    assert.equal(final.investigationOutcome, "complete");
    assert.equal(final.publication.status, "published");
  }));

const TERMINATIONS = [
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
      assert.deepEqual(tracker.labels, ["bug"]);
      if (script.close) assert.match(state.cleanupError, /close failed/u);
    }));
}

test("a runner that reports readiness is accepted only when it announces the first turn, and once", () =>
  withExploreFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const seen = {};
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
    });
    const out = await fixture.run(fixture.args(), seams.dependencies);
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.equal(seen.atReference, 0);
    assert.equal(seen.beforeReady, 0);
    assert.equal(seen.recordBeforeReady.activity, undefined);
    assert.deepEqual(seen.afterReady, ["read", "add", "read"]);
    assert.equal(operations(tracker).filter((x) => x === "add").length, 1);
    assert.equal(operations(tracker).filter((x) => x === "remove").length, 1);
    assert.deepEqual(tracker.labels, ["bug"]);
  }));

const gitConfig = (fixture, ...args) => fixture.git(fixture.source, ...args);
const PRE_WORK_FAILURES = [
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
  test(`${name} before the first turn adds and removes no label and still ends failed`, () =>
    withExploreFixture(async (fixture) => {
      await script.prepare?.(fixture);
      const tracker = fakeTracker({ labels: ["bug"] });
      const { prepare: _prepare, ...seamOptions } = script;
      const seams = fixture.seams({ tracker, ...seamOptions });
      const out = await fixture.run(fixture.args(), seams.dependencies);
      assert.equal(out.code, 1, out.err.join("\n"));
      assert.deepEqual(tracker.calls, []);
      const state = await fixture.savedExplore();
      assert.equal(state.terminationReason, termination);
      assert.match(JSON.stringify(state.errors ?? state.error ?? ""), message);
      assert.equal(state.activity, undefined);
      assert.equal(exploreFinalEnded(state), true);
    }));
}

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
    global.setTimeout = (callback, delay, ...rest) =>
      real(callback, delay === 30 * 60_000 ? 5 : delay, ...rest);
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
    assert.deepEqual(tracker.labels, ["bug"]);
  }));

test("a failed authoritative final save permits no removal, keeps the attempt, and still releases the lease", () =>
  withExploreFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const seams = fixture.seams({ tracker });
    const { saveRecordAtomically } = await import("./save-record.mjs");
    const saveRecord = async (path, contents) => {
      if (contents.includes("finalEndedAt")) throw new Error("disk full");
      return saveRecordAtomically(path, contents);
    };
    const out = await fixture.run(
      fixture.args().slice(1),
      { ...seams.dependencies, saveRecord },
      { rejects: true, call: runExploreCommand }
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

test("a fallible setup step after lease acquisition releases the lease and touches no label", () =>
  withExploreFixture(async (fixture) => {
    // The runtime directory cannot be created because its parent is a file.
    await writeFile(join(fixture.canonical, "runtime"), "not a directory");
    const tracker = fakeTracker({ labels: ["bug"] });
    const seams = fixture.seams({ tracker });
    const out = await fixture.run(fixture.args(), seams.dependencies, {
      rejects: true,
    });
    assert.ok(out.thrown);
    assert.deepEqual(tracker.calls, []);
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
    ]) {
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
      assert.equal(state.activity.policy, "skipped");
      assert.equal(state.activity.skipReason, reason);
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
      seams.dependencies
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
      control.dependencies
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
    assert.equal(state.publication.status, "published");
    assert.match(
      out.err.join("\n"),
      /Activity label agent:in-progress add (failed|unknown)/u
    );
    assert.equal(exploreFinalEnded(state), true);
  }));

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
      const { saveRecordAtomically } = await import("./save-record.mjs");
      let saves = 0;
      const saveRecord = async (path, contents) => {
        saves += 1;
        if (saves === 1) throw new Error("disk full");
        return saveRecordAtomically(path, contents);
      };
      const out = await fixture.run(
        fixture.args().slice(1),
        { ...seams.dependencies, saveRecord },
        { call: runExploreCommand }
      );
      assert.equal(out.code, 0, out.err.join("\n"));
      assert.match(
        out.err.join("\n"),
        /not added: acceptance could not be saved/u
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
      seams.dependencies
    );
    assert.equal(retry.code, 0, retry.err.join("\n"));
    const after = await fixture.savedExplore();
    assert.equal(after.publication.status, "published");
    assert.equal(tracker.calls.length, callsBefore);
    assert.equal(after.activity.attempt, before.activity.attempt);
    assert.equal(seams.phaseRunners.length, 1);
  }));

const legacyRecord = (id, extra = {}) => ({
  taskId: id,
  runId: id,
  kind: "explore",
  repo: "owner/project",
  issue: 5,
  investigationOutcome: "complete",
  terminationReason: "normal",
  publication: { status: "published" },
  history: [],
  ...extra,
});

async function seedRecord(directory, record) {
  await writeFile(
    join(directory, `${record.taskId}.json`),
    JSON.stringify(record)
  );
}

test("managed admission refuses an unresolved legacy Explore record, a running engine record and a corrupt record, without a runner or label call", () =>
  withExploreFixture(async (fixture) => {
    const records = [
      ["explore-legacy", legacyRecord("explore-legacy")],
      [
        "task-running",
        { taskId: "task-running", status: "running", currentPhase: "checks" },
      ],
    ];
    for (const [name, record] of records) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await seedRecord(fixture.canonical, record);
      const tracker = fakeTracker({ labels: ["bug"] });
      const seams = fixture.seams({ tracker });
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const out = await fixture.run(fixture.args(), seams.dependencies, {
        rejects: true,
      });
      assert.match(out.thrown.message, /Managed activity refused/u, name);
      assert.deepEqual(tracker.calls, []);
      assert.equal(seams.phaseRunners.length, 0);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await import("node:fs/promises").then((fs) =>
        fs.rm(join(fixture.canonical, `${record.taskId}.json`))
      );
    }
    await writeFile(join(fixture.canonical, "broken.json"), "{");
    const seams = fixture.seams({ tracker: fakeTracker() });
    const out = await fixture.run(fixture.args(), seams.dependencies, {
      rejects: true,
    });
    assert.match(out.thrown.message, /corrupt or unreadable/u);
    // Unmanaged directories are never scanned.
    await mkdir(fixture.alternate, { recursive: true });
    await writeFile(join(fixture.alternate, "broken.json"), "{");
    const alternate = await fixture.run(
      fixture.args(["--state-dir", fixture.alternate]),
      fixture.seams({ tracker: fakeTracker() }).dependencies
    );
    assert.equal(alternate.code, 0, alternate.err.join("\n"));
  }));

test("readiness artifacts, even damaged ones, never refuse Explore admission", () =>
  withExploreFixture(async (fixture) => {
    const { canonical } = fixture;
    await writeFile(
      join(canonical, "publication-parent-readiness-1.json"),
      JSON.stringify({ taskId: "parent", status: "published", comment: {} })
    );
    await writeFile(
      join(canonical, "answer-parent-0123456789abcdef01234567.json"),
      JSON.stringify({ taskId: "parent", commentId: "201", revisions: [] })
    );
    await writeFile(join(canonical, "answer-lineage-parent.json"), "{ broken");
    await writeFile(join(canonical, "publication-parent.json"), "[]");
    const tracker = fakeTracker({ labels: ["bug"] });
    const out = await fixture.run(
      fixture.args(),
      fixture.seams({ tracker }).dependencies
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.equal(operations(tracker).includes("add"), true);
  }));

test("a legacy Explore record whose final save is provable counts as resolved and admits a managed run", () =>
  withExploreFixture(async (fixture) => {
    await seedRecord(
      fixture.canonical,
      legacyRecord("explore-legacy", {
        terminationReason: "execution-failure",
        error: "runner exploded",
      })
    );
    const tracker = fakeTracker({ labels: ["bug"] });
    const out = await fixture.run(
      fixture.args(),
      fixture.seams({ tracker }).dependencies
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.equal(operations(tracker).includes("add"), true);
  }));

test("final-end evidence: a current-format end needs finalEndedAt; legacy records are accepted only when the final save is provable", () => {
  const ended = {
    kind: "explore",
    terminationReason: "normal",
    finalEndedAt: "2026-11-15T10:00:00.000Z",
  };
  assert.equal(exploreFinalEnded(ended), true);
  assert.equal(exploreFinalEnded({ ...ended, terminationReason: null }), false);
  assert.equal(
    exploreFinalEnded({ ...ended, finalEndedAt: "not a time" }),
    false
  );
  // Legacy (saved before this feature): no activity facts.
  const legacy = (extra) => ({
    kind: "explore",
    terminationReason: "normal",
    publication: { status: "published" },
    ...extra,
  });
  // `normal` and `deadline` were both saved at an early checkpoint, before cleanup.
  assert.equal(exploreFinalEnded(legacy()), false);
  assert.equal(
    exploreFinalEnded(legacy({ terminationReason: "deadline" })),
    false
  );
  assert.equal(
    exploreFinalEnded(legacy({ terminationReason: "deadline", error: "late" })),
    false
  );
  assert.equal(exploreFinalEnded(legacy({ terminationReason: null })), false);
  // These terminations, and an error text, were first saved by the one save that follows cleanup.
  for (const reason of [
    "interrupted",
    "execution-failure",
    "context-loading-failure",
    "repository-initialization-failure",
  ])
    assert.equal(
      exploreFinalEnded(legacy({ terminationReason: reason })),
      true
    );
  assert.equal(
    exploreFinalEnded(legacy({ error: "publication failed" })),
    true
  );
  // An operator abandonment is not cleanup evidence, whatever termination it wrote. Each of its two marks (the
  // event, and the end time it saved) refuses on its own.
  assert.equal(
    exploreFinalEnded(
      legacy({
        terminationReason: "interrupted",
        events: [{ type: "operator-abandoned" }],
      })
    ),
    false
  );
  assert.equal(
    exploreFinalEnded(
      legacy({
        terminationReason: "interrupted",
        endedAt: "2026-11-15T10:00:00.000Z",
      })
    ),
    false
  );
  // A legacy record with neither mark and an unrelated event is still provable.
  assert.equal(
    exploreFinalEnded(
      legacy({ terminationReason: "interrupted", events: [{ type: "retry" }] })
    ),
    true
  );
  // A current-format save that carries activity history is never legacy.
  assert.equal(
    exploreFinalEnded(
      legacy({ terminationReason: "interrupted", activityHistory: [] })
    ),
    false
  );
  // A non-text termination is never evidence.
  assert.equal(exploreFinalEnded(legacy({ terminationReason: 7 })), false);
  // A record saved by the current format that never reached its final save stays unresolved.
  assert.equal(
    exploreFinalEnded(
      legacy({
        terminationReason: "interrupted",
        activity: { attempt: "a" },
      })
    ),
    false
  );
});
