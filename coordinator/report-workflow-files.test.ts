import assert from "node:assert/strict";
import test from "node:test";
import { buildRunReport } from "./report.ts";
import type { RunReportState } from "./report.ts";

test("workflow publication refusal reports passing checks, retained commit and manual publishing steps", () => {
  const commit = "a".repeat(40);
  const body = buildRunReport({
    taskId: "workflow-task",
    status: "failed",
    events: [{ type: "publication-started", commit, base: "release/1.x" }],
    failedStage: "workflow-files-need-human",
    currentHead: commit,
    startingCommit: "b".repeat(40),
    runRepository: { repositoryPath: "/runs/workflow-task.git" },
    checkAttempts: [{ attempt: 1, head: commit, result: "passed" }],
  } as RunReportState);
  assert.match(body, /checks passed/);
  assert.match(body, /\.github\/workflows[\s\S]*GitHub App cannot write/);
  assert.match(body, new RegExp(`refs/factory/publication/${commit}`));
  assert.match(
    body,
    /your own checkout of the target repository, where `origin` is its GitHub remote/,
  );
  assert.match(body, /git fetch '\/runs\/workflow-task\.git'/);
  assert.match(body, /git push origin/);
  assert.ok(
    body.includes(
      "gh pr create --head 'factory/workflow-aaaaaaaaaaaa' --base 'release/1.x' --fill",
    ),
  );
});

test("workflow refusal handles a prior publication, quoted repository path and legacy checkout", () => {
  const commit = "a".repeat(40);
  const base = {
    taskId: "workflow-task",
    status: "failed",
    events: [],
    failedStage: "workflow-files-need-human",
    currentHead: commit,
    publication: { branch: "factory/existing" },
  };
  const body = buildRunReport({
    ...base,
    runRepository: { repositoryPath: "/runs/operator's repo" },
  });
  assert.match(
    body,
    /previously published branch factory\/existing was not updated/,
  );
  assert.ok(body.includes("git fetch '/runs/operator'\\''s repo'"));
  assert.match(body, /--base 'main'/);
  const legacy = buildRunReport(base);
  assert.match(legacy, /original checkout/);
  assert.doesNotMatch(legacy, /commit is retained at/);
  assert.ok(
    legacy.includes(
      `git push origin '${commit}:refs/heads/factory/workflow-aaaaaaaaaaaa'`,
    ),
  );
  assert.match(legacy, /gh pr create --head 'factory\/workflow-aaaaaaaaaaaa'/);
});

test("workflow refusal before the checks says they did not run", () => {
  const commit = "a".repeat(40);
  const body = buildRunReport({
    taskId: "workflow-task",
    status: "failed",
    events: [],
    failedStage: "workflow-files-need-human",
    currentHead: commit,
    runRepository: { repositoryPath: "/runs/workflow-task.git" },
    checkAttempts: [],
  } as RunReportState);
  assert.match(body, /checks did not run/);
  assert.doesNotMatch(body, /checks passed/);
});
