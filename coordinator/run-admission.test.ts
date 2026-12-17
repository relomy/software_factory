import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { parseOptions, validateRunOptions } from "./cli-options.ts";
import { withSource } from "./cli-independent-task-fixtures.ts";
import { admitRun } from "./run-admission.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const dependencies = {
  fetchIssue: async () => ({ title: "Fixture", body: "Work", comments: [] }),
  fetchOpenBlockers: async (): Promise<string[]> => [],
  setRequestSummary: () => {},
  summarizeInActions: false,
  reportRefusal: async () => {},
};

test("an implement admission is a run with its head: the starting commit", () =>
  withSource(async ({ source, stateDir }) => {
    git(
      source,
      "remote",
      "add",
      "origin",
      "https://github.com/example/fixture",
    );
    const options = parseOptions([
      "--issue",
      "7",
      "--repo",
      source,
      "--state-dir",
      stateDir,
    ]);
    validateRunOptions(options, { hasRequest: false });
    const admitted = await admitRun(options, undefined, dependencies);
    assert.equal(admitted.kind, "run");
    assert.equal(admitted.startingCommit, git(source, "rev-parse", "main"));
    assert.equal(admitted.task.input.head, admitted.startingCommit);
  }));

test("a review admission has no head until the pull request is read", () =>
  withSource(async ({ source, stateDir }) => {
    const options = parseOptions([
      "--review-pr",
      "5",
      "--repo",
      source,
      "--state-dir",
      stateDir,
    ]);
    validateRunOptions(options, { hasRequest: true });
    const request = { task: { id: "review-5", input: {} } };
    const admitted = await admitRun(options, request, dependencies);
    assert.equal(admitted.kind, "review");
    assert.equal(admitted.task.input.head, undefined);
  }));

test("publication recovery admits the saved task without a head", () =>
  withSource(async ({ source, stateDir }) => {
    git(
      source,
      "remote",
      "add",
      "origin",
      "https://github.com/example/fixture",
    );
    const options = parseOptions([
      "--issue",
      "7",
      "--repo",
      source,
      "--state-dir",
      stateDir,
      "--runner",
      "sandcastle",
      "--recover-publication",
    ]);
    validateRunOptions(options, { hasRequest: false });
    const head = "a".repeat(40);
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      join(stateDir, "github-example-fixture-issue-7.json"),
      JSON.stringify({
        taskId: "saved-task",
        status: "failed",
        executionConfig: { runner: "sandcastle" },
        events: [{ type: "publication-started", commit: head }],
        implementationReport: {},
        sourceAssociation: {},
        currentHead: head,
        runRepository: { status: "initialized", currentHead: head },
      }),
    );
    const admitted = await admitRun(options, undefined, dependencies);
    assert.equal(admitted.kind, "publication-recovery");
    assert.equal(admitted.task.id, "saved-task");
    assert.equal(admitted.task.input.head, undefined);
    assert.equal(admitted.resumePublication, true);
  }));

test("a routing refusal hands its closed facts to the refusal report before it throws", () =>
  withSource(async ({ source, stateDir }) => {
    git(
      source,
      "remote",
      "add",
      "origin",
      "https://github.com/example/fixture",
    );
    const options = parseOptions([
      "--issue",
      "7",
      "--repo",
      source,
      "--state-dir",
      stateDir,
      "--route-saved-state",
    ]);
    validateRunOptions(options, { hasRequest: false });
    const run = "123e4567-e89b-12d3-a456-426614174000";
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      join(stateDir, "github-example-fixture-issue-7.json"),
      JSON.stringify({
        taskId: "github-example-fixture-issue-7",
        status: "running",
        diagnosticsRunIds: [run],
        events: [{ type: "diagnostics-linked", runId: run }],
      }),
    );
    const order: string[] = [];
    const reported: unknown[] = [];
    await assert.rejects(
      admitRun(options, undefined, {
        ...dependencies,
        setRequestSummary: () => order.push("summary"),
        reportRefusal: async (refusal) => {
          order.push("report");
          reported.push(refusal);
        },
      }),
      /already running/u,
    );
    // The refusal's summary facts are set first; the report is the last thing before the throw.
    assert.equal(order.at(-1), "report");
    assert.equal(order.filter((step) => step === "report").length, 1);
    assert.deepEqual(reported, [
      {
        code: "running",
        message:
          "The implementation task is already running; inspect its saved state before reapplying the request.",
        taskId: "github-example-fixture-issue-7",
        runId: run,
        issue: 7,
        stateDirectory: stateDir,
      },
    ]);
  }));

const blockedOptions = (source: string, stateDir: string) => {
  git(source, "remote", "add", "origin", "https://github.com/example/fixture");
  const options = parseOptions([
    "--issue",
    "7",
    "--repo",
    source,
    "--state-dir",
    stateDir,
  ]);
  validateRunOptions(options, { hasRequest: false });
  return options;
};

test("an issue with an open blocker is refused with a comment naming it and no run", () =>
  withSource(async ({ source, stateDir }) => {
    const options = blockedOptions(source, stateDir);
    const reported: unknown[] = [];
    await assert.rejects(
      admitRun(options, undefined, {
        ...dependencies,
        fetchOpenBlockers: async () => ["#910", "other/repo#4"],
        reportRefusal: async (refusal) => {
          reported.push(refusal);
        },
      }),
      /blocked by open issues: #910, other\/repo#4/u,
    );
    assert.deepEqual(reported, [
      {
        code: "open-blocker",
        message: "The issue is blocked by open issues: #910, other/repo#4.",
        taskId: "github-example-fixture-issue-7",
        runId: null,
        issue: 7,
        stateDirectory: stateDir,
      },
    ]);
  }));

test("an issue whose blockers are all closed, or that has none, runs", () =>
  withSource(async ({ source, stateDir }) => {
    const options = blockedOptions(source, stateDir);
    // The reader returns open blockers only, so closed ones arrive as an empty list.
    const admitted = await admitRun(options, undefined, dependencies);
    assert.equal(admitted.kind, "run");
  }));

test("an unreadable blocker list is refused, not skipped", () =>
  withSource(async ({ source, stateDir }) => {
    const options = blockedOptions(source, stateDir);
    const reported: { code: string }[] = [];
    await assert.rejects(
      admitRun(options, undefined, {
        ...dependencies,
        fetchOpenBlockers: async () => {
          throw new Error("HTTP 403: Resource not accessible by integration");
        },
        reportRefusal: async (refusal) => {
          reported.push(refusal);
        },
      }),
      /blockers could not be read.*HTTP 403: Resource not accessible by integration/su,
    );
    assert.deepEqual(
      reported.map(({ code }) => code),
      ["blockers-unreadable"],
    );
    // The issue comment stays closed text; the cause is for the factory host's failed run.
    assert.doesNotMatch(JSON.stringify(reported), /HTTP 403/u);
  }));
