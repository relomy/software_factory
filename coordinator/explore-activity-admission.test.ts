// Explore activity at the coordinator lifecycle/command seam: the production CLI over real temporary Git
// repositories with an injected GitHub seam, fake label tracker and scripted phase runner. Never a model, GitHub or
// the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import { report } from "./fixtures/explore.ts";
import { exploreFinalEnded } from "./saved-record-end.ts";
import {
  fakeTracker,
  operations,
  withExploreFixture,
} from "./explore-activity-typed-fixtures.ts";

interface SeededRecord {
  taskId: string;
  [field: string]: unknown;
}

const legacyRecord = (id: string, extra = {}) => ({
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

async function seedRecord(directory: string, record: SeededRecord) {
  await writeFile(
    join(directory, `${record.taskId}.json`),
    JSON.stringify(record),
  );
}

test("managed admission refuses an unresolved legacy Explore record, a running engine record and a corrupt record, without a runner or label call", () =>
  withExploreFixture(async (fixture) => {
    const records: [string, SeededRecord][] = [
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
        fs.rm(join(fixture.canonical, `${record.taskId}.json`)),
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
      fixture.seams({ tracker: fakeTracker() }).dependencies,
    );
    assert.equal(alternate.code, 0, alternate.err.join("\n"));
  }));

test("readiness artifacts, even damaged ones, never refuse Explore admission", () =>
  withExploreFixture(async (fixture) => {
    const { canonical } = fixture;
    await writeFile(
      join(canonical, "publication-parent-readiness-1.json"),
      JSON.stringify({ taskId: "parent", status: "published", comment: {} }),
    );
    await writeFile(
      join(canonical, "answer-parent-0123456789abcdef01234567.json"),
      JSON.stringify({ taskId: "parent", commentId: "201", revisions: [] }),
    );
    await writeFile(join(canonical, "answer-lineage-parent.json"), "{ broken");
    await writeFile(join(canonical, "publication-parent.json"), "[]");
    const tracker = fakeTracker({ labels: ["bug"] });
    const out = await fixture.run(
      fixture.args(),
      fixture.seams({ tracker }).dependencies,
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
      }),
    );
    const tracker = fakeTracker({ labels: ["bug"] });
    const out = await fixture.run(
      fixture.args(),
      fixture.seams({ tracker }).dependencies,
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
    false,
  );
  // Legacy (saved before this feature): no activity facts.
  const legacy = (extra?: Record<string, unknown>) => ({
    kind: "explore",
    terminationReason: "normal",
    publication: { status: "published" },
    ...extra,
  });
  // `normal` and `deadline` were both saved at an early checkpoint, before cleanup.
  assert.equal(exploreFinalEnded(legacy()), false);
  assert.equal(
    exploreFinalEnded(legacy({ terminationReason: "deadline" })),
    false,
  );
  assert.equal(
    exploreFinalEnded(legacy({ terminationReason: "deadline", error: "late" })),
    false,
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
      true,
    );
  assert.equal(
    exploreFinalEnded(legacy({ error: "publication failed" })),
    true,
  );
  // An operator abandonment is not cleanup evidence, whatever termination it wrote. Each of its two marks (the
  // event, and the end time it saved) refuses on its own.
  assert.equal(
    exploreFinalEnded(
      legacy({
        terminationReason: "interrupted",
        events: [{ type: "operator-abandoned" }],
      }),
    ),
    false,
  );
  assert.equal(
    exploreFinalEnded(
      legacy({
        terminationReason: "interrupted",
        endedAt: "2026-11-15T10:00:00.000Z",
      }),
    ),
    false,
  );
  // A legacy record with neither mark and an unrelated event is still provable.
  assert.equal(
    exploreFinalEnded(
      legacy({ terminationReason: "interrupted", events: [{ type: "retry" }] }),
    ),
    true,
  );
  // A current-format save that carries activity history is never legacy.
  assert.equal(
    exploreFinalEnded(
      legacy({ terminationReason: "interrupted", activityHistory: [] }),
    ),
    false,
  );
  // A non-text termination is never evidence.
  assert.equal(exploreFinalEnded(legacy({ terminationReason: 7 })), false);
  // A record saved by the current format that never reached its final save stays unresolved.
  assert.equal(
    exploreFinalEnded(
      legacy({
        terminationReason: "interrupted",
        activity: { attempt: "a" },
      }),
    ),
    false,
  );
});

test("a running record of another repository admits an Explore run, and one of its own repository refuses it", () =>
  withExploreFixture(async (fixture) => {
    await seedRecord(fixture.canonical, {
      taskId: "task-other",
      status: "running",
      history: [],
      sourceAssociation: { repo: "someone/else", issue: 3 },
    });
    const admitted = await fixture.run(
      fixture.args(),
      fixture.seams({ tracker: fakeTracker({ labels: ["bug"] }) }).dependencies,
    );
    assert.equal(admitted.code, 0, admitted.err.join("\n"));
    await seedRecord(fixture.canonical, {
      taskId: "task-same",
      status: "running",
      history: [],
      sourceAssociation: { repo: "OWNER/Project", issue: 3 },
    });
    const refused = await fixture.run(
      fixture.args(),
      fixture.seams({ tracker: fakeTracker({ labels: ["bug"] }) }).dependencies,
      { rejects: true },
    );
    assert.match(refused.thrown.message, /task-same\.json/u);
  }));

test("runs for two repositories overlap in one state directory, and a second run for one of them is refused", () =>
  withExploreFixture(async (fixture) => {
    const elsewhere = await mkdtemp(join(tmpdir(), "factory-expl-other-"));
    try {
      // A second repository, `other/project`, beside the fixture's `owner/project`.
      const other = createScratchRepo(join(elsewhere, "source"));
      git(
        other,
        "remote",
        "add",
        "origin",
        "https://github.com/other/project.git",
      );
      await writeFile(join(other, "README.md"), "seed\n");
      git(other, "add", ".");
      git(other, "commit", "-q", "-m", "seed");
      const argsFor = (repository: string) => {
        const args = fixture.args();
        args[args.indexOf("--repo") + 1] = repository;
        return args;
      };
      // The first run holds its record unresolved, and its lease, until released.
      let started!: () => void;
      const running = new Promise<void>((resolve) => {
        started = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = fixture.run(
        argsFor(fixture.source),
        fixture.seams({
          tracker: fakeTracker({ labels: ["bug"] }),
          async run() {
            started();
            await gate;
            return report;
          },
        }).dependencies,
      );
      await running;
      try {
        // Admitted beside it: the running record is of another repository.
        const second = await fixture.run(
          argsFor(other),
          fixture.seams({ tracker: fakeTracker({ labels: ["bug"] }) })
            .dependencies,
        );
        assert.equal(second.code, 0, second.err.join("\n"));
        // Refused: the running run's repository is the same.
        const again = await fixture.run(
          argsFor(fixture.source),
          fixture.seams({ tracker: fakeTracker({ labels: ["bug"] }) })
            .dependencies,
          { rejects: true },
        );
        assert.match(again.thrown.message, /repo-lease\.owner\+project\.lock/u);
      } finally {
        release();
      }
      const done = await first;
      assert.equal(done.code, 0, done.err.join("\n"));
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  }));
