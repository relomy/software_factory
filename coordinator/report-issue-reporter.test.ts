// Report publication through the issue reporter: an existing marked report is updated, never duplicated, a publication
// failure leaves the run outcome alone, and the writer needs an explicit credential and writes only to the report
// target. Fake tracker client, temporary state directory; never GitHub.
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import { createIssueReporter, reportMarker } from "./report.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";
import {
  coordinatorIdentity,
  fakeClient,
  reportOptions,
  runner,
  target,
  task,
  withState,
  type ReporterOptions,
  type ReportRun,
} from "./report-fixtures.ts";

type PublishRequest = Parameters<
  ReturnType<typeof createIssueReporter>["publish"]
>[0];

test("publication detects an existing report and does not duplicate it", () =>
  withState(async (dir) => {
    const client = fakeClient([
      { id: 99, body: "x\n<!-- software-factory-run-report:report-task -->" },
    ]);
    const state: ReportRun = await runTask(
      task,
      runner(),
      dir,
      reportOptions(client),
    );
    assert.equal(client.comments.length, 1);
    assert.equal(state.report!.status, "updated");
    assert.equal(state.report!.commentId, 99);
    assert.match(
      client.comments[0]!.body,
      /Factory run report-task: human-review/,
    );
  }));

test("a current marked report is left alone and unrelated comments are untouched", async () => {
  const unrelated = { id: 1, body: "unrelated" };
  const current = { id: 2, body: `current ${reportMarker("report-task")}` };
  const client = fakeClient([unrelated, current]);
  const reporter = createIssueReporter({
    session: fakeWriterSession({ mode: "explicit-credential" }),
    client,
  } as ReporterOptions);
  const result = await reporter.publish({
    issue: target,
    taskId: "report-task",
    body: current.body,
  } as PublishRequest);
  assert.equal(result.status, "already-current");
  assert.equal(
    client.calls.some(([kind]) => kind === "update"),
    false,
  );
  assert.deepEqual(client.comments, [unrelated, current]);
});

test("checks-only recovery updates its marked report and retains earlier execution evidence", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const failed: ReportRun = await runTask(
      task,
      runner({
        checks: () => ({
          result: "failed",
          findings: ["first failure"],
        }),
      }),
      dir,
      reportOptions(client),
    );
    assert.equal(failed.status, "checks-failed");
    const commentId = client.comments[0]!.id;
    const completed: ReportRun = await runTask(
      task,
      runner({ checks: () => ({ result: "passed" }) }),
      dir,
      { ...reportOptions(client), resumeChecks: true },
    );
    assert.equal(completed.status, "human-review");
    assert.equal(client.comments.length, 1);
    assert.equal(client.comments[0]!.id, commentId);
    assert.match(
      client.comments[0]!.body,
      /Factory run report-task: human-review/,
    );
    assert.equal(client.calls.filter(([kind]) => kind === "create").length, 1);
    assert.equal(client.calls.filter(([kind]) => kind === "update").length, 1);
    assert.deepEqual(
      completed.checkAttempts!.map(({ result }) => result),
      ["failed", "passed"],
    );
    assert.equal(completed.reportHistory![0]!.status, "published");
  }));

test("a failed recovery report update preserves the old comment and records failure without changing outcome", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const failed: ReportRun = await runTask(
      task,
      runner({
        checks: () => ({
          result: "failed",
          findings: ["first failure"],
        }),
      }),
      dir,
      reportOptions(client),
    );
    const oldBody = client.comments[0]!.body;
    client.updateComment = async () => {
      throw new Error("tracker update failed");
    };
    const completed: ReportRun = await runTask(
      task,
      runner({ checks: () => ({ result: "passed" }) }),
      dir,
      { ...reportOptions(client), resumeChecks: true },
    );
    assert.equal(completed.status, "human-review");
    assert.equal(completed.report!.status, "failed");
    assert.match(completed.report!.error!, /tracker update failed/);
    assert.equal(client.comments.length, 1);
    assert.equal(client.comments[0]!.body, oldBody);
    assert.equal(completed.reportHistory![0]!.status, "published");
    assert.deepEqual(
      completed.checkAttempts!.map(({ result }) => result),
      ["failed", "passed"],
    );
    assert.notEqual(failed.status, completed.status);
  }));

test("a report failure is recorded and does not change the run outcome", () =>
  withState(async (dir) => {
    const client = fakeClient();
    client.createComment = async () => {
      throw new Error("tracker down");
    };
    const state: ReportRun = await runTask(
      task,
      runner(),
      dir,
      reportOptions(client),
    );
    assert.equal(state.status, "human-review");
    assert.equal(state.report!.status, "failed");
    assert.match(state.report!.error!, /tracker down/);
  }));

test("the writer fails closed on a session that cannot write and never uses ambient gh", () => {
  const client = fakeClient();
  assert.throws(
    () =>
      createIssueReporter({
        // @ts-expect-error TS2322: a `none` session, on purpose
        session: fakeWriterSession({ mode: "none" }),
        client,
      }),
    /writer session that can write/i,
  );
  assert.throws(
    () =>
      createIssueReporter({
        session: fakeWriterSession({ mode: "explicit-credential" }),
      } as ReporterOptions),
    /client/i,
  );
  assert.equal(client.calls.length, 0);
});

test("the reporter writes only to the report target issue", () =>
  withState(async (dir) => {
    const client = fakeClient();
    await runTask(task, runner(), dir, reportOptions(client));
    assert.deepEqual(client.calls, [
      ["list", 7],
      ["create", 7],
    ]);
  }));

test("runs without a report target do not report", () =>
  withState(async (dir) => {
    const state: ReportRun = await runTask(task, runner(), dir, {
      coordinatorIdentity,
    });
    assert.equal(state.report, undefined);
  }));
