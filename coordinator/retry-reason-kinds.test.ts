// Every needs-human reason kind has a decided retry treatment: whether it is a retry basis (`retry.mjs`), and whether
// the retry report and Actions summary name it (`retry-text.mjs`). Both modules are JavaScript, so the tables below are
// typed by `ReasonKind`: a new kind fails typecheck here until both are decided, and the tests hold the modules to it.
import assert from "node:assert/strict";
import test from "node:test";
import type { ReasonKind } from "./reason-kind.ts";
import { retryProblem } from "./retry.mjs";
import { closedRetryFacts } from "./retry-text.mjs";

const RETRY_BASIS = {
  question: "question",
  blocked: "blocked",
  "correction-exhausted": null,
  "invalid-pr-text": null,
  "invalid-result": null,
} satisfies Record<ReasonKind, string | null>;

const RETRY_TEXT_REASON = {
  question: "question",
  blocked: "blocked",
  "correction-exhausted": "unknown",
  "invalid-pr-text": "unknown",
  "invalid-result": "invalid-result",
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
      kind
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
      kind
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
      kind
    );
});
