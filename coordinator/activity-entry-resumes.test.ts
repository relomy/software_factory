// Issue activity through the engine entry paths (manual task files, explicit --source-issue, both supported
// resumes) at the CLI seam: injected phase runner and label transport over real temporary Git repositories.
// Never a model, GitHub or the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fakeTracker, operations } from "./activity-typed-fixtures.ts";
import type { ActivityRecord } from "./activity-record-fixtures.ts";
import { fields } from "./shape-parsers.ts";
// Supported resumes of a manual task at the CLI seam: a fresh correlated attempt, the saved source association,
// legacy records and unresolved executions. Shared fixture: `activity-entry-fixture.ts`.
import {
  LABEL,
  checksFailed,
  dependencies,
  readJson,
  runCli,
  runners,
  withFixture,
} from "./activity-entry-fixture.ts";
import type { TransportRequest } from "./activity-entry-fixture.ts";

test("--resume-checks of a checks-failed run starts a fresh correlated attempt that retains the earlier one", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const first = await runCli(
      fixture.args(),
      dependencies({ tracker, phaseRunner: checksFailed() }),
    );
    assert.notEqual(first.code, 0);
    const before = await readJson(fixture.statePath());
    assert.equal(before.status, "checks-failed");
    assert.equal(before.activity?.sync?.status, "confirmed");
    assert.deepEqual(tracker.labels, ["bug"]);

    const seen: {
      add?: {
        status?: unknown;
        attempt?: unknown;
        sync?: NonNullable<ActivityRecord["activity"]>["sync"];
        history?: number;
      };
    } = {};
    const resumedTracker = fakeTracker({
      labels: ["bug"],
      observe: async (operation) => {
        if (operation !== "add") return;
        const saved = await readJson(fixture.statePath());
        seen.add = {
          status: saved.status,
          attempt: saved.activity?.attempt,
          sync: saved.activity?.sync,
          history: saved.activityHistory?.length,
        };
      },
    });
    const out = await runCli(
      fixture.args("--resume-checks"),
      dependencies({ tracker: resumedTracker }),
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    const after = await readJson(fixture.statePath());
    assert.notEqual(after.activity?.attempt, before.activity?.attempt);
    assert.ok(seen.add);
    assert.equal(seen.add.status, "running");
    assert.equal(seen.add.attempt, after.activity?.attempt);
    // The earlier attempt's end and latest sync evidence is history, never current.
    assert.equal(seen.add.sync?.status === "confirmed", false);
    assert.equal(seen.add.history, 1);
    assert.equal(after.activityHistory?.[0]?.attempt, before.activity?.attempt);
    assert.equal(after.activityHistory?.[0]?.sync?.status, "confirmed");
    assert.equal(after.activity?.sync?.status, "confirmed");
    assert.deepEqual(operations(resumedTracker), [
      "read",
      "add",
      "read",
      "read",
      "remove",
      "read",
    ]);
    assert.deepEqual(resumedTracker.labels, ["bug"]);
    assert.equal(LABEL, "agent:in-progress");
  }));

test("a resume that supplies a different source issue is refused before the retained work is reopened or changed", () =>
  withFixture(async (fixture) => {
    const first = await runCli(
      fixture.args(),
      dependencies({
        tracker: fakeTracker(),
        phaseRunner: checksFailed(),
      }),
    );
    assert.notEqual(first.code, 0);
    const before = await readFile(fixture.statePath(), "utf8");
    // Same report configuration and execution configuration; only the source issue changes.
    await fixture.writeTask({ sourceIssue: { repo: "o/r", issue: 8 } });
    const tracker = fakeTracker();
    const phaseRunner = runners();
    const out = await runCli(
      fixture.args("--resume-checks"),
      dependencies({ tracker, phaseRunner }),
    );
    // A refusal names the error and never reprints the saved execution's outcome as this attempt's result.
    assert.ok(out.thrown instanceof Error);
    assert.match(out.thrown?.message ?? "", /source issue o\/r#7.*o\/r#8/);
    assert.deepEqual(out.out, []);
    assert.deepEqual(phaseRunner.phases, []);
    assert.deepEqual(tracker.calls, []);
    assert.equal(await readFile(fixture.statePath(), "utf8"), before);
  }));

test("a resume that supplies no association inherits the saved one: the label is added for it and nothing is retargeted", () =>
  withFixture(async (fixture) => {
    const first = await runCli(
      fixture.args(),
      dependencies({
        tracker: fakeTracker(),
        phaseRunner: checksFailed(),
      }),
    );
    assert.notEqual(first.code, 0);
    assert.deepEqual((await readJson(fixture.statePath())).sourceAssociation, {
      repo: "o/r",
      issue: 7,
    });

    // The resume's task file and flags name no association at all.
    const task = fields(
      JSON.parse(await readFile(fixture.taskPath, "utf8")),
      "the task",
    );
    delete fields(task.input, "input").sourceIssue;
    await writeFile(fixture.taskPath, JSON.stringify(task));
    const tracker = fakeTracker();
    const built: TransportRequest[] = [];
    const out = await runCli(
      fixture.args("--resume-checks"),
      dependencies({ tracker, built }),
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.doesNotMatch(out.err.join("\n"), /skipped/);
    const saved = await readJson(fixture.statePath());
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 7 });
    assert.equal(saved.activity?.policy, "enabled");
    assert.equal(saved.activity?.skipReason, undefined);
    assert.equal(saved.activityHistory?.length, 1);
    assert.equal(operations(tracker).includes("add"), true);
    assert.equal(operations(tracker).includes("remove"), true);
    // The transport is built for the saved association's repository and issue.
    assert.deepEqual(
      built.map(({ repo, issue }) => ({ repo, issue })),
      [{ repo: "o/r", issue: 7 }],
    );
  }));

test("a legacy record without an association takes a validated explicit one on resume, or a visible skip, never an inference", () =>
  withFixture(
    async (fixture) => {
      const first = await runCli(
        fixture.args(),
        dependencies({
          tracker: fakeTracker(),
          phaseRunner: checksFailed(),
        }),
      );
      assert.notEqual(first.code, 0);
      assert.equal(
        (await readJson(fixture.statePath())).sourceAssociation,
        undefined,
      );

      // Resume without any association: a visible skip, nothing retargeted.
      const skippedTracker = fakeTracker();
      const skipped = await runCli(
        fixture.args("--resume-checks"),
        dependencies({ tracker: skippedTracker, phaseRunner: checksFailed() }),
      );
      assert.notEqual(skipped.code, 0);
      assert.deepEqual(skippedTracker.calls, []);
      assert.match(skipped.err.join("\n"), /skipped \(missing-association/);

      // Resume with an explicit association: saved before the add.
      const tracker = fakeTracker();
      const out = await runCli(
        fixture.args("--resume-checks", "--source-issue", "7"),
        dependencies({ tracker }),
      );
      assert.equal(out.code, 0, out.err.join("\n"));
      const saved = await readJson(fixture.statePath());
      assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 7 });
      assert.equal(saved.activity?.policy, "enabled");
      assert.equal(operations(tracker).includes("add"), true);
    },
    { sourceIssue: null },
  ));

test("a resume in an alternate directory works with a visible skip, its own lease and no transport", () =>
  withFixture(async (fixture) => {
    const alternate = ["--state-dir", fixture.alternate];
    const first = await runCli(
      fixture.args(...alternate),
      dependencies({
        tracker: fakeTracker(),
        phaseRunner: checksFailed(),
      }),
    );
    assert.notEqual(first.code, 0);
    const built: TransportRequest[] = [];
    const tracker = fakeTracker();
    const out = await runCli(
      fixture.args("--resume-checks", ...alternate),
      dependencies({ tracker, built }),
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.deepEqual(built, []);
    assert.deepEqual(tracker.calls, []);
    const saved = await readJson(fixture.statePath(fixture.alternate));
    assert.equal(saved.activity?.skipReason, "alternate-state-directory");
    assert.equal(saved.activityHistory?.length, 1);
    assert.equal(saved.status, "human-review");
  }));

test("a supported resume is still refused when a different canonical execution is unresolved, before anything is reopened", () =>
  withFixture(async (fixture) => {
    const first = await runCli(
      fixture.args(),
      dependencies({
        tracker: fakeTracker(),
        phaseRunner: checksFailed(),
      }),
    );
    assert.notEqual(first.code, 0);
    // A different execution that arose after the first one ended and never resolved.
    await writeFile(
      join(fixture.canonical, "other-task.json"),
      JSON.stringify({ taskId: "other-task", status: "running" }),
    );
    const before = await readFile(fixture.statePath(), "utf8");
    const tracker = fakeTracker();
    const phaseRunner = runners();
    const out = await runCli(
      fixture.args("--resume-checks"),
      dependencies({ tracker, phaseRunner }),
    );
    assert.ok(out.thrown instanceof Error);
    assert.match(
      out.thrown?.message ?? "",
      /Managed activity refused: other-task\.json/,
    );
    assert.deepEqual(out.out, []);
    assert.deepEqual(phaseRunner.phases, []);
    assert.deepEqual(tracker.calls, []);
    assert.equal(await readFile(fixture.statePath(), "utf8"), before);
  }));
