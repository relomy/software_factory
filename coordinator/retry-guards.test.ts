import assert from "node:assert/strict";
import test from "node:test";
import { retryProblem } from "./retry.ts";
import type { RetryCandidate } from "./retry.ts";
import { REPORT_MARKER_PREFIX } from "./report.ts";

const head = "a".repeat(40);
function record(basis: string, extra: Partial<RetryCandidate> = {}) {
  const questionKind: RetryCandidate["reasonKind"] = "question";
  return {
    taskId: "sample-task",
    status: basis === "question" ? "needs-human" : "checks-failed",
    ...(basis === "question" ? { reasonKind: questionKind } : {}),
    ...(basis === "pre-existing"
      ? { checkAttempts: [{ attribution: [{ attribution: "pre-existing" }] }] }
      : {}),
    ...(basis === "setup"
      ? {
          failedStage: "setup",
          setupFailure: {
            command: "npm ci",
            exitCode: 1,
            timedOut: false,
            output: "",
            commit: head,
          },
        }
      : {}),
    sourceAssociation: { repo: "owner/repo", issue: 1 },
    runRepository: { status: "initialized" },
    startingCommit: head,
    currentHead: head,
    request: { title: "old title", request: "old body", comments: ["old"] },
    diagnosticsRunIds: ["123e4567-e89b-12d3-a456-426614174000"],
    events: [
      {
        type: "diagnostics-linked",
        runId: "123e4567-e89b-12d3-a456-426614174000",
      },
      { type: "task-ended" },
    ],
    history: [],
    ...extra,
  };
}
const task = (comments = ["old", "new"], tip = head) => ({
  input: { head: tip, comments },
});

test("run cap allows runs one and two and refuses run three", () => {
  for (const runNumber of [undefined, 1, 2])
    assert.deepEqual(
      retryProblem(record("question", { runNumber }), { task: task() }),
      { basis: "question" },
    );
  const result = retryProblem(record("question", { runNumber: 3 }), {
    task: task(),
  });
  assert.equal(result.refusal, "cap-reached");
  assert.match(result.message, /3/);
});

test("question retry requires a changed non-report comment", () => {
  const old = record("question");
  assert.equal(
    retryProblem(old, { task: task(["old"]) }).refusal,
    "no-new-input",
  );
  assert.deepEqual(retryProblem(old, { task: task() }), { basis: "question" });
  assert.equal(
    retryProblem(old, {
      task: task(["old", `report ${REPORT_MARKER_PREFIX}x`]),
    }).refusal,
    "no-new-input",
  );
  assert.equal(
    retryProblem({ ...old, request: undefined }, { task: task() }).refusal,
    "unavailable-record",
  );
  const changedRequest = {
    ...old,
    request: { ...old.request, title: "changed", request: "changed" },
  };
  assert.equal(
    retryProblem(changedRequest, { task: task(["old"]) }).refusal,
    "no-new-input",
  );
  const reportOnlySaved = {
    ...old,
    request: {
      ...old.request,
      comments: ["old", `report ${REPORT_MARKER_PREFIX}x`],
    },
  };
  assert.equal(
    retryProblem(reportOnlySaved, { task: task(["old"]) }).refusal,
    "no-new-input",
  );
});

test("pre-existing retry accepts either new comments or a moved main tip", () => {
  const old = record("pre-existing");
  assert.equal(
    retryProblem(old, { task: task(["old"]) }).refusal,
    "no-new-input",
  );
  assert.deepEqual(retryProblem(old, { task: task(["old"], "b".repeat(40)) }), {
    basis: "pre-existing",
  });
  assert.deepEqual(retryProblem(old, { task: task() }), {
    basis: "pre-existing",
  });
});

test("setup retry does not require changed issue input or main", () => {
  assert.deepEqual(retryProblem(record("setup"), { task: task(["old"]) }), {
    basis: "setup",
  });
});
