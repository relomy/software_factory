// Every needs-human reason kind has a decided retry treatment: whether it is a retry basis, and whether the retry
// report and Actions summary name it (`retry-text.ts`). The run outcome (`run-outcome-read.ts`) decides the basis, so a
// new kind fails typecheck there; these tests hold retry to it through its entry point. Retry text's table of the kinds
// it names is typed by `ReasonKind`, and so is the expected wording here: a new kind fails typecheck in both until its
// wording is decided.
import assert from "node:assert/strict";
import test from "node:test";
import type { ReasonKind } from "./reason-kind.ts";
import { retryProblem } from "./retry.ts";
import { closedRetryFacts, retryReportLines } from "./retry-text.ts";

// `invalid-pr-text` is a basis only where it can end a run that is retryable at all: at implementation time. A
// reviewer's invalid PR text reached review, which refuses a retry first (below).
const RETRY_BASIS: Readonly<Record<string, string | null>> = {
  question: "question",
  blocked: "blocked",
  "correction-exhausted": null,
  "unresolved-findings": null,
  "invalid-pr-text": "invalid-pr-text",
  "invalid-pr-title": "invalid-pr-title",
};

const RETRY_TEXT_REASON = {
  question: "question",
  blocked: "blocked",
  "correction-exhausted": "unknown",
  "unresolved-findings": "unknown",
  "invalid-pr-text": "invalid-pr-text",
  "invalid-pr-title": "invalid-pr-title",
} satisfies Record<ReasonKind, ReasonKind | "unknown">;

const runId = "123e4567-e89b-12d3-a456-426614174000";

function endedRecord(reasonKind: ReasonKind) {
  return {
    taskId: "sample-task",
    status: "needs-human",
    reasonKind,
    sourceAssociation: { repo: "owner/repo", issue: 1 },
    runRepository: { status: "initialized" },
    startingCommit: "a".repeat(40),
    currentHead: "a".repeat(40),
    request: { title: "Title", request: "Request", comments: [] },
    diagnosticsRunIds: [runId],
    events: [{ type: "diagnostics-linked", runId }],
    history: [],
  };
}

test("each needs-human reason kind has its decided retry basis", () => {
  const task = { input: { head: "b".repeat(40), comments: ["new"] } };
  for (const [kind, basis] of Object.entries(RETRY_BASIS))
    assert.deepEqual(
      retryProblem(endedRecord(kind as ReasonKind), { task }),
      basis
        ? { basis }
        : {
            refusal: "not-retryable",
            message: "Saved status needs-human is not retryable",
          },
      kind,
    );
});

test("a question or blocked retry without a new issue comment is refused for no new input", () => {
  // The saved request had no comments, and neither does the current issue.
  const task = { input: { head: "b".repeat(40), comments: [] } };
  for (const kind of ["question", "blocked"] as const)
    assert.deepEqual(
      retryProblem(endedRecord(kind), { task }),
      {
        refusal: "no-new-input",
        message:
          "No new input to act on; post a comment on the issue, then reapply the label",
      },
      kind,
    );
});

test("an unreadable result ended `failed`: it retries without a new issue comment and its retry line names the status basis", () => {
  const task = { input: { head: "b".repeat(40), comments: [] } };
  const unreadable = {
    ...endedRecord("question"),
    status: "failed",
    reasonKind: "invalid-result" as const,
  };
  assert.deepEqual(retryProblem(unreadable, { task }), { basis: "failed" });
  const [line] = retryReportLines({
    retryOf: { runId, status: "failed", reasonKind: "invalid-result" },
    events: [{ type: "retry", basis: "failed" }],
    runNumber: 2,
    startingCommit: "a".repeat(40),
  });
  assert.equal(line, `Retry of run ${runId} (ended failed/failed)`);
});

test("invalid PR text from the implementation retries without a new issue comment; from a review it is refused", () => {
  const task = { input: { head: "b".repeat(40), comments: [] } };
  const implementation = {
    ...endedRecord("invalid-pr-text"),
    reasonPhase: "implementation",
    history: [{ phase: "implementation", status: "completed" }],
  };
  assert.deepEqual(retryProblem(implementation, { task }), {
    basis: "invalid-pr-text",
  });
  // Like a setup failure, it needs no input at all, so issue comments that cannot be read do not refuse it.
  assert.deepEqual(
    retryProblem(implementation, { task: { input: { head: "b".repeat(40) } } }),
    { basis: "invalid-pr-text" },
  );
  const review = {
    ...endedRecord("invalid-pr-text"),
    reasonPhase: "review",
    history: [
      { phase: "implementation", status: "completed" },
      { phase: "review", status: "completed" },
    ],
  };
  assert.deepEqual(retryProblem(review, { task }), {
    refusal: "not-retryable",
    message: "The saved record has source changes or publication activity",
  });
});

test("the retry of an implementation's invalid PR text names that reason in its report line", () => {
  const [line] = retryReportLines({
    retryOf: { runId, status: "needs-human", reasonKind: "invalid-pr-text" },
    events: [{ type: "retry", basis: "invalid-pr-text" }],
    runNumber: 2,
    startingCommit: "a".repeat(40),
  });
  assert.equal(
    line,
    `Retry of run ${runId} (ended needs-human/invalid-pr-text)`,
  );
});

test("each needs-human reason kind is named or withheld in retry text as decided", () => {
  for (const [kind, reason] of Object.entries(RETRY_TEXT_REASON))
    assert.equal(
      closedRetryFacts({
        runId,
        status: "needs-human",
        reason: kind,
        runNumber: 2,
      }).reason,
      reason,
      kind,
    );
});
