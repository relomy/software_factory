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
