// The activity target: the item a run's labels are written to, separate from the source association that supplies
// context. Engine seam, fixture runner and a fake tracker. Shared fixture: `activity-run-fixture.ts`.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { activityFor, run, withDirectories } from "./activity-run-fixture.ts";
import { fakeTracker } from "./activity-typed-fixtures.ts";
import { savedRecord } from "./activity-record-fixtures.ts";
import { outcomeOf, SOURCE } from "./activity-fixtures.ts";
// A namespace import, so a missing export fails the test that needs it rather than the whole file.
import * as activityModule from "./activity.ts";
import type { CliOptions } from "./cli-options.ts";
import { issueActivity } from "./source-association-request.ts";

const ATTENTION = "agent:needs-attention";
const PR = { repo: "o/r", number: 99, kind: "pull-request" } as const;
const reviewActivity = (
  state: string,
  tracker: unknown,
  extra: Record<string, unknown> = {},
) =>
  activityFor(state, tracker, {
    source: { repo: "o/r", issue: 12 },
    target: PR,
    review: true,
    clearAttention: true,
    ...extra,
  } as never);

test("a review labels its pull request and never the source issue, which stays the association", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const { activity } = reviewActivity(state, tracker);
    const { result } = await run("human-review", state, { activity });
    assert.equal(result.status, "human-review");
    assert.deepEqual([...new Set(tracker.calls.map((c) => c.issue))], [99]);
    assert.deepEqual(tracker.labels, ["bug"]);
    assert.ok(tracker.calls.some((c) => c.operation === "add"));
    const saved = await savedRecord(state, "activity-task");
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 12 });
    assert.deepEqual(
      (saved as { activityTarget?: unknown }).activityTarget,
      PR,
    );
  }));

test("a hand-opened pull request with no source association is labelled, not skipped", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const { activity, warnings } = reviewActivity(state, tracker, {
      source: undefined,
    });
    await run("human-review", state, { activity });
    const saved = await savedRecord(state, "activity-task");
    assert.equal(saved.activity?.policy, "enabled");
    assert.equal(saved.sourceAssociation, undefined);
    assert.deepEqual(warnings, []);
    assert.deepEqual(
      tracker.calls.filter((c) => c.operation === "add").map((c) => c.issue),
      [99],
    );
    assert.deepEqual(tracker.labels, ["bug"]);
  }));

for (const status of ["needs-human", "failed"]) {
  test(`a review ending ${status} leaves the attention label on the pull request and no in-progress label`, () =>
    withDirectories(async ({ state }) => {
      const tracker = fakeTracker({ labels: ["bug"] });
      const { activity } = reviewActivity(state, tracker);
      const { result } = await run(status, state, { activity });
      if (status !== "failed") assert.equal(result.status, status);
      assert.deepEqual(tracker.labels, ["bug", ATTENTION]);
    }));
}

test("a review whose pull request cannot be resolved skips as missing-association and never falls back to its source issue", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    // No repository path, so the checkout's slug, and with it the pull request target, cannot be resolved.
    const request = issueActivity({
      options: { reviewPullRequest: 99, runner: "sandcastle" } as CliOptions,
      writers: { tracker },
      sourceIssue: SOURCE,
      createActivityTracker: () => tracker,
    });
    const warnings: string[] = [];
    await run("failed", state, {
      activity: {
        ...request,
        canonicalDirectory: state,
        warn: (message: string) => warnings.push(message),
      },
    });
    assert.deepEqual(tracker.calls, []);
    assert.match(warnings.join("\n"), /skipped \(missing-association/);
    const saved = await savedRecord(state, "activity-task");
    assert.equal(saved.activity?.skipReason, "missing-association");
    assert.deepEqual(saved.sourceAssociation, SOURCE);
    assert.equal(
      activityModule.savedActivityTarget(
        saved as { sourceAssociation?: unknown },
      ),
      undefined,
    );
  }));

for (const status of ["checks-failed", "human-review"]) {
  test(`a review ending ${status} leaves no attention label`, () =>
    withDirectories(async ({ state }) => {
      const tracker = fakeTracker({ labels: ["bug"] });
      const { activity } = reviewActivity(state, tracker);
      const { result } = await run(status, state, { activity });
      assert.equal(result.status, status);
      assert.deepEqual(tracker.labels, ["bug"]);
      assert.equal(
        tracker.calls.some(
          (c) => c.operation === "add" && c.label === ATTENTION,
        ),
        false,
      );
    }));
}

test("a stale attention label on the pull request is cleared at start", () =>
  withDirectories(async ({ state }) => {
    const labels = ["bug", ATTENTION];
    const tracker = fakeTracker({
      labels,
    });
    const { activity } = reviewActivity(state, tracker);
    const { result } = await run("human-review", state, { activity });
    assert.equal(result.status, "human-review");
    assert.deepEqual(labels, ["bug"]);
    assert.deepEqual(
      tracker.calls
        .filter((c) => c.operation === "remove" && c.label === ATTENTION)
        .map((c) => c.issue),
      [99],
    );
  }));

test("a failed label write on the pull request leaves the outcome unchanged and the warning names it", () =>
  withDirectories(async ({ state }) => {
    const control = await run("human-review", state, {
      activity: undefined,
    }).then(({ result }) => result.status);
    await rmStateRecord(state);
    const tracker = fakeTracker({
      labels: ["bug"],
      hooks: {
        add: () => {
          throw new Error("boom");
        },
      },
    });
    const { activity, warnings } = reviewActivity(state, tracker);
    const { result } = await run("human-review", state, { activity });
    assert.equal(result.status, control);
    assert.match(
      warnings.join("\n"),
      /agent:in-progress on pull request o\/r#99 add/,
    );
  }));

test("a failed label removal on the pull request leaves the outcome and report unchanged and the warning names it", () =>
  withDirectories(async ({ root, state }) => {
    const control = await run("human-review", join(root, "control"), {
      activity: undefined,
    });
    const tracker = fakeTracker({
      labels: ["bug"],
      hooks: {
        remove: () => {
          throw new Error("boom");
        },
      },
    });
    const { activity, warnings } = reviewActivity(state, tracker);
    const { result } = await run("human-review", state, { activity });
    assert.deepEqual(
      outcomeOf(result as never),
      outcomeOf(control.result as never),
    );
    assert.match(
      warnings.join("\n"),
      /agent:in-progress on pull request o\/r#99 removal .*remove the stale agent:in-progress label/,
    );
  }));

test("an implementation keeps labelling its source issue as an issue target", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker();
    const { activity, warnings } = activityFor(state, tracker);
    await run("human-review", state, { activity });
    assert.deepEqual([...new Set(tracker.calls.map((c) => c.issue))], [7]);
    assert.deepEqual(warnings, []);
    const saved = await savedRecord(state, "activity-task");
    assert.deepEqual((saved as { activityTarget?: unknown }).activityTarget, {
      repo: SOURCE.repo,
      number: SOURCE.issue,
      kind: "issue",
    });
  }));

test("a record saved before targets existed reads as an issue target equal to its source association", () => {
  assert.deepEqual(
    activityModule.savedActivityTarget({ sourceAssociation: SOURCE }),
    { repo: "o/r", number: 7, kind: "issue" },
  );
  assert.equal(activityModule.savedActivityTarget({}), undefined);
});

test("resuming a record saved without a target labels and unlabels its source issue", () =>
  withDirectories(async ({ state }) => {
    await run("checks-failed", state, {
      activity: activityFor(state, fakeTracker()).activity,
    });
    const path = join(state, "activity-task.json");
    const { activityTarget: _, ...legacy } = JSON.parse(
      await readFile(path, "utf8"),
    ) as Record<string, unknown>;
    await writeFile(path, JSON.stringify(legacy));
    const tracker = fakeTracker({ labels: ["bug"] });
    const { activity, warnings } = activityFor(state, tracker, {
      source: undefined,
    });
    const { result } = await run("human-review", state, {
      activity,
      resumeChecks: true,
    });
    assert.equal(result.status, "human-review");
    assert.deepEqual(
      tracker.calls
        .filter((c) => c.operation !== "read")
        .map((c) => [c.operation, c.issue, c.label]),
      [
        ["add", 7, "agent:in-progress"],
        ["remove", 7, "agent:in-progress"],
      ],
    );
    assert.deepEqual(tracker.labels, ["bug"]);
    assert.deepEqual(warnings, []);
  }));

test("a resume that supplies a different target is refused before anything changes", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker();
    await run("checks-failed", state, {
      activity: reviewActivity(state, tracker).activity,
    });
    const bytes = await readFile(join(state, "activity-task.json"), "utf8");
    const before = tracker.calls.length;
    const other = reviewActivity(state, tracker, {
      target: { repo: "o/r", number: 100, kind: "pull-request" },
    });
    const { result } = await run("human-review", state, {
      activity: other.activity,
      resumeChecks: true,
    });
    assert.ok(result.error instanceof Error);
    assert.match(
      result.error.message,
      /activity target pull request o\/r#99 but pull request o\/r#100 was supplied/,
    );
    assert.equal(
      await readFile(join(state, "activity-task.json"), "utf8"),
      bytes,
    );
    assert.equal(tracker.calls.length, before);
  }));

test("a review refused at admission by an unresolved canonical record saves nothing", () =>
  withDirectories(async ({ state }) => {
    await mkdir(state, { recursive: true });
    await writeFile(
      join(state, "older.json"),
      JSON.stringify({
        taskId: "older",
        status: "running",
        history: [],
        events: [],
      }),
    );
    const tracker = fakeTracker();
    const { activity } = reviewActivity(state, tracker, { source: undefined });
    const { result } = await run("human-review", state, { activity });
    assert.match(String((result as { error?: unknown }).error), /unresolved/);
    assert.deepEqual(tracker.calls, []);
    assert.equal((await readdir(state)).includes("activity-task.json"), false);
  }));

async function rmStateRecord(state: string) {
  const { rm } = await import("node:fs/promises");
  await rm(join(state, "activity-task.json"), { force: true });
}

// issueActivity as the CLI builds it for an issue run (no review, no writers): the label transport is made for the
// target the engine resolved, and the requests the transport factory receives are recorded.
const issueRun = (
  state: string,
  tracker: unknown,
  sourceIssue: typeof SOURCE | undefined,
  requests: { target: unknown }[],
) => {
  const request = issueActivity({
    options: { runner: "sandcastle" } as CliOptions,
    writers: undefined,
    sourceIssue,
    createActivityTracker: (made) => {
      requests.push(made);
      return tracker;
    },
  });
  const warnings: string[] = [];
  return {
    warnings,
    activity: {
      ...request,
      canonicalDirectory: state,
      warn: (message: string) => warnings.push(message),
    },
  };
};

test("a resume that names no source builds the label transport for the saved source's issue target", () =>
  withDirectories(async ({ state }) => {
    await run("checks-failed", state, {
      activity: activityFor(state, fakeTracker()).activity,
    });
    const tracker = fakeTracker();
    const requests: { target: unknown }[] = [];
    const { activity, warnings } = issueRun(
      state,
      tracker,
      undefined,
      requests,
    );
    const { result } = await run("human-review", state, {
      activity,
      resumeChecks: true,
    });
    assert.equal(result.status, "human-review");
    assert.deepEqual(warnings, []);
    assert.deepEqual(requests, [
      { target: { repo: "o/r", number: 7, kind: "issue" } },
    ]);
    assert.deepEqual([...new Set(tracker.calls.map((c) => c.issue))], [7]);
  }));

test("a run with no source and no saved one has no target, so it skips and never asks for a label transport", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker();
    const requests: { target: unknown }[] = [];
    const { activity, warnings } = issueRun(
      state,
      tracker,
      undefined,
      requests,
    );
    await run("human-review", state, { activity });
    assert.deepEqual(requests, []);
    assert.deepEqual(tracker.calls, []);
    assert.match(warnings.join("\n"), /skipped \(missing-association/);
  }));
