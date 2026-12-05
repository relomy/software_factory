// Shared fixture of the checks-failed kind tests: the retry answer for a run the engine ended. Not a test file.
import { retryProblem } from "./retry.ts";
import type { RetryCandidate, RetryDecision } from "./retry.ts";
import { id } from "./retry-fixture.ts";
import type { SavedRun } from "./saved-run-validation.ts";

/** What retry decides for an ended run, given the fields retry needs before it reaches the end's status and kind (a
 * saved source association, an initialized run repository, a saved request and a run id) and a task with a new
 * comment and a moved `main` tip, so no answer is refused for want of new input. */
export function retryAnswer(state: SavedRun): RetryDecision {
  const linked = { type: "diagnostics-linked", runId: id };
  const candidate: RetryCandidate = {
    ...state,
    taskId: "sample-task",
    sourceAssociation: { repo: "owner/repo", issue: 1 },
    runRepository: { status: "initialized" },
    request: { comments: [] },
    diagnosticsRunIds: [id],
    events: [...(state.events ?? []), linked],
  };
  return retryProblem(candidate, {
    task: { input: { head: "b".repeat(40), comments: ["new"] } },
  });
}

/** The same record with no saved reason kind, as a `checks-failed` end saved it before ends saved a kind: retry reads
 * its answer from the check facts, as it did then. A pin asserts the same answer for both records, so the answer it
 * pins is the one retry gave before kinds. */
export function withoutReasonKind(state: SavedRun): SavedRun {
  const record: SavedRun & { reasonKind?: unknown } = { ...state };
  delete record.reasonKind;
  return record;
}

/** A not-retryable refusal for a saved status. */
export const notRetryable = {
  refusal: "not-retryable",
  message: "Saved status checks-failed is not retryable",
};

/** The refusal for a run that reached publication or review. */
export const publicationActivity = {
  refusal: "not-retryable",
  message: "The saved record has source changes or publication activity",
};
