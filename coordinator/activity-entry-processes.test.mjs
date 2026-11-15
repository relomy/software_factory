// The engine entry paths across actual processes with deterministic file barriers: a readiness child (through the
// production readiness command, preparation and dispatch included), publication, and alternate-directory execution
// against a managed engine run. No live model, GitHub or sleeps.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  LABEL,
  exists,
  git,
  withFixture,
} from "./activity-process-fixture.mjs";

const READINESS_ID = "github-o-r-issue-9-readiness";

const readinessArguments = (fixture, extra = []) => [
  "readiness",
  "--repo",
  fixture.source,
  "--issue",
  "9",
  "--branch",
  "main",
  "--codex-home",
  fixture.codexHome,
  "--source-issue",
  "9",
  ...extra,
];

const ghLog = async (shared) =>
  (await readFile(join(shared, "gh.log"), "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean);

for (const point of [
  "accepted",
  "terminal-save",
  "runner-close",
  "final-sync",
]) {
  test(
    `a readiness child fails promptly while an engine run is paused at ${point}, then runs and reports activity after release`,
    { timeout: 120_000 },
    () =>
      withFixture(async (fixture) => {
        const { canonical, launch, start, labels, calls } = fixture;
        const first = start("a", 7, { barriers: [point] });
        await first.reached(point);

        const refused = await launch("r1", readinessArguments(fixture)).done;
        assert.notEqual(refused.code, 0);
        assert.match(refused.stderr, /single-active-task lease/);
        // Preparation and dispatch created no record and no activity; the refused child made no label call.
        assert.equal(
          (await calls()).some(
            (line) => line.startsWith("r1 ") && /add|remove|read/.test(line)
          ),
          false
        );
        assert.equal(
          await exists(join(canonical, `${READINESS_ID}.json`)),
          false
        );
        assert.equal((await labels()).includes(LABEL), true);

        await first.release(point);
        assert.equal((await first.done).code, 0);
        assert.deepEqual(await labels(), ["bug"]);

        const ran = await launch("r2", readinessArguments(fixture)).done;
        assert.equal(ran.code, 0, ran.stderr);
        const saved = JSON.parse(
          await readFile(join(canonical, `${READINESS_ID}.json`), "utf8")
        );
        assert.equal(saved.status, "readiness-complete");
        assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 9 });
        assert.equal(saved.activity.sync.status, "confirmed");
        const lines = await calls();
        assert.equal(lines.filter((line) => line === "r2 add").length, 1);
        assert.equal(lines.filter((line) => line === "r2 remove").length, 1);
        assert.deepEqual(await labels(), ["bug"]);
      })
  );
}

test(
  "readiness takes no lock in the dispatch gap, and a different execution left unresolved there refuses the child",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { canonical, launch, start, labels, calls } = fixture;
      const readiness = launch("r", readinessArguments(fixture), {
        barriers: ["dispatch-gap"],
      });
      await readiness.reached("dispatch-gap");
      // Preparation holds no wrapper lock and has accepted nothing.
      assert.equal(await exists(join(canonical, "active-task.lock")), false);
      assert.equal(
        await exists(join(canonical, `${READINESS_ID}.json`)),
        false
      );

      // In the gap another execution is accepted and then crashes, leaving its record and a stranded lease.
      const other = start("b", 8, { barriers: ["accepted"] });
      await other.reached("accepted");
      other.crash();
      await other.done;
      const stranded = JSON.parse(
        await readFile(join(canonical, "github-o-r-issue-8.json"), "utf8")
      );
      assert.equal(stranded.status, "running");
      // The operator clears the stale lock; that does not resolve the saved running record.
      await (
        await import("node:fs/promises")
      ).rm(join(canonical, "active-task.lock"), { force: true });

      await readiness.release("dispatch-gap");
      const result = await readiness.done;
      assert.notEqual(result.code, 0);
      assert.match(
        result.stderr,
        /Managed activity refused: github-o-r-issue-8\.json is an unresolved running execution/
      );
      assert.equal(
        await exists(join(canonical, `${READINESS_ID}.json`)),
        false
      );
      assert.equal(
        (await calls()).some(
          (line) => line.startsWith("r ") && line !== "r dispatch"
        ),
        false
      );
      // The crashed run's label is stale, not removed by anything.
      assert.equal((await labels()).includes(LABEL), true);
    })
);

test(
  "publication fails promptly while the lease is held, adds no activity, and proceeds after release",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { canonical, launch, start, shared, calls } = fixture;
      const parent = join(canonical, `${READINESS_ID}.json`);
      await writeFile(
        parent,
        JSON.stringify({
          taskId: READINESS_ID,
          status: "needs-human",
          questions: ["Which one?"],
          sourceAssociation: { repo: "o/r", issue: 9 },
          history: [{ phase: "readiness", status: "completed", attempt: 1 }],
        })
      );
      // The question comment already exists, so publication reconciles it by its marker.
      await writeFile(
        join(shared, "gh-comments.json"),
        JSON.stringify([
          {
            id: 1,
            body: `<!-- software-factory-readiness:${READINESS_ID}/readiness-1 -->\n### Readiness questions\n\n- Which one?\n\nPlease answer these questions before implementation proceeds.`,
            created_at: "2026-11-09T00:00:00Z",
            html_url: "https://example.test/comment/1",
          },
        ])
      );
      const before = await readFile(parent, "utf8");
      const publish = (name) =>
        launch(name, [
          "readiness",
          "publish",
          "--repo",
          fixture.source,
          "--issue",
          "9",
        ]);

      const first = start("a", 7, { barriers: ["runner-close"] });
      await first.reached("runner-close");
      const refused = await publish("p1").done;
      assert.notEqual(refused.code, 0);
      assert.match(refused.stderr, /single-active-task lease/);
      // The refused command only read the issue (as before taking the lease); it wrote nothing.
      assert.deepEqual(
        (await ghLog(shared)).filter((line) => !line.startsWith("issue view")),
        []
      );

      await first.release("runner-close");
      assert.equal((await first.done).code, 0);
      const published = await publish("p2").done;
      assert.equal(published.code, 0, published.stderr);
      // It ran its own publication (the readiness result label), under the lease it acquired after release.
      assert.equal(
        (await ghLog(shared)).some((line) => line.startsWith("issue edit 9")),
        true
      );
      // Publication is not execution: no attempt, no label call, record unchanged.
      assert.equal(await readFile(parent, "utf8"), before);
      assert.equal(
        (await calls()).some((line) => line.startsWith("p")),
        false
      );
    })
);

test(
  "alternate-directory execution and supported recovery work beside a managed run, with visible skips; a canonical alias is still managed",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { root, launch, start, labels, calls, aliases, source, codexHome } =
        fixture;
      const head = git(source, "rev-parse", "HEAD");
      const taskPath = join(root, "task.json");
      await writeFile(
        taskPath,
        JSON.stringify({
          id: "manual-one",
          title: "Manual",
          request: "Do it.",
          input: { head, sourceIssue: { repo: "o/r", issue: 7 } },
        })
      );
      await mkdir(join(root, "alt"));
      const manual = (...extra) => [
        "run",
        "--task",
        taskPath,
        "--repo",
        source,
        "--runner",
        "sandcastle",
        "--model",
        "m",
        "--codex-home",
        codexHome,
        "--branch",
        "factory/manual-one",
        ...extra,
      ];
      const alternate = ["--state-dir", join(root, "alt")];

      const managed = start("a", 7, { barriers: ["accepted"] });
      await managed.reached("accepted");

      const aliased = await launch("x", manual("--state-dir", aliases[0])).done;
      assert.notEqual(aliased.code, 0);
      assert.match(aliased.stderr, /single-active-task lease/);

      const failed = await launch("u1", manual(...alternate), {
        env: { ACTIVITY_CHECKS_FAIL: "1" },
      }).done;
      assert.notEqual(failed.code, 0);
      assert.match(failed.stderr, /skipped \(alternate-state-directory/);
      const resumed = await launch(
        "u2",
        manual("--resume-checks", ...alternate)
      ).done;
      assert.equal(resumed.code, 0, resumed.stderr);
      assert.match(resumed.stderr, /skipped \(alternate-state-directory/);
      const saved = JSON.parse(
        await readFile(join(root, "alt", "manual-one.json"), "utf8")
      );
      assert.equal(saved.status, "human-review");
      assert.equal(saved.activityHistory.length, 1);
      assert.deepEqual(
        (await readdir(join(root, "alt"))).includes("active-task.lock"),
        false
      );
      // No transport and no label call for either unmanaged run; the managed label stays.
      assert.equal(
        (await calls()).some((line) => /^(x|u1|u2) /.test(line)),
        false
      );
      assert.equal((await labels()).includes(LABEL), true);

      await managed.release("accepted");
      assert.equal((await managed.done).code, 0);
      assert.deepEqual(await labels(), ["bug"]);
    })
);
