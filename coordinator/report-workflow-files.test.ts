import assert from "node:assert/strict";
import test from "node:test";
import { buildRunReport } from "./report.mjs";

test("workflow publication refusal reports passing checks, retained commit and manual publishing steps", () => {
  const commit = "a".repeat(40);
  const body = buildRunReport({
    taskId: "workflow-task",
    status: "failed",
    events: [],
    failedStage: "workflow-files-need-human",
    currentHead: commit,
    startingCommit: "b".repeat(40),
    runRepository: { repositoryPath: "/runs/workflow-task.git" },
    checkAttempts: [{ attempt: 1, head: commit, result: "passed" }],
  });
  assert.match(body, /checks passed/);
  assert.match(body, /\.github\/workflows[\s\S]*GitHub App cannot write/);
  assert.match(body, new RegExp(`refs/factory/publication/${commit}`));
  assert.match(body, /git fetch '\/runs\/workflow-task\.git'/);
  assert.match(body, /git push origin/);
  assert.match(body, /open a pull request/);
});

test("workflow refusal handles a prior publication, quoted repository path and legacy checkout", () => {
  const base = {
    taskId: "workflow-task",
    status: "failed",
    events: [],
    failedStage: "workflow-files-need-human",
    currentHead: "a".repeat(40),
    publication: { branch: "factory/existing" },
  };
  const body = buildRunReport({
    ...base,
    runRepository: { repositoryPath: "/runs/operator's repo" },
  });
  assert.match(
    body,
    /previously published branch factory\/existing was not updated/
  );
  assert.ok(body.includes("git fetch '/runs/operator'\\''s repo'"));
  const legacy = buildRunReport(base);
  assert.match(legacy, /original checkout/);
  assert.doesNotMatch(legacy, /commit is retained at/);
});
