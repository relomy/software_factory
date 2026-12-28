// A pull request review's checks on its fix commits (ADR 0019), run while the review phase is open: what running a checks
// phase inside the review leaves behind, and what the run records of a failed run. Private to
// `coordinator/phase-execution.ts`.
import { persist } from "../run-persistence.ts";
import { isFactoryText } from "../publication.ts";
import {
  fixChecksNote,
  type FixChecker,
  type FixChecksRecord,
} from "../review-fix-checks.ts";
import type { HistoryEntry } from "../phase-execution-types.ts";
import type { SavedRun } from "../saved-run-resume.ts";

export function makeFixChecking({
  state,
  statePath,
  checkFixes,
}: {
  state: SavedRun;
  statePath: string;
  checkFixes: FixChecker | undefined;
}) {
  // Set while the fix commits are being checked, so the checks phase spends no automatic retry: the review's own is
  // still unspent, and the fix commits would not survive one.
  let running = false;
  // The checks phase leaves the run in it: the review is put back as the current phase and the last history entry,
  // which the failure end and the resume read.
  const inReview = (review: HistoryEntry) => async (head: string) => {
    running = true;
    try {
      return await checkFixes!(head);
    } finally {
      running = false;
      state.currentPhase = review.phase;
      const index = state.history.indexOf(review);
      if (index >= 0) state.history.splice(index, 1);
      state.history.push(review);
      await persist(statePath, state);
    }
  };
  // What became of the failed checks: the run record, and the one line the review comment carries.
  const recordChecks = async (record: FixChecksRecord) => {
    const at = new Date().toISOString();
    state.events.push({
      type: "review-fix-checks",
      head: record.head,
      check: record.failure.check,
      command: record.failure.command,
      kind: record.failure.kind,
      repair: record.repair,
      kept: record.kept,
      ...(record.steppedBack ? { steppedBack: record.steppedBack } : {}),
      ...(record.checkedBack ? { checkedBack: record.checkedBack } : {}),
      at,
    });
    if (!record.kept)
      state.events.push({
        type: "review-fixes-discarded",
        head: record.head,
        reason: "checks-failed",
        at,
      });
    state.reviewFixChecksNote = fixChecksNote(record);
    await persist(statePath, state);
  };
  return {
    running: () => running,
    // What a checks phase run inside the review adds to its context: its sandbox is open and still needed, so a check
    // that times out stops its own sandbox only.
    checksContext: (phase: string) =>
      running && phase === "checks" ? { keepWorkspaceOnTimeout: true } : {},
    // What the pull request review phase's context carries: whether the fix turn may correct the description (the factory
    // owns the pull request and its text still has the hash the factory wrote, ADR 0019), and, when the run has a
    // checker, the checks on its fix commits.
    reviewContext: (review: HistoryEntry) => ({
      descriptionCorrectable:
        state.pullRequestReview?.factoryOwned !== false &&
        isFactoryText(state.publication?.pullRequest?.body),
      ...(checkFixes
        ? { checkFixes: inReview(review), recordFixChecks: recordChecks }
        : {}),
    }),
  };
}
