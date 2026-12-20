// A pull request review's checks on its fix commits (ADR 0019), run while the review phase is open: what running a checks
// phase inside the review leaves behind, and what the run records of a failed run. Private to
// `coordinator/phase-execution.ts`.
import { persist } from "../run-persistence.ts";
import {
  fixChecksNote,
  type FixChecksRecord,
  type FixChecksVerdict,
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
  checkFixes: ((head: string) => Promise<FixChecksVerdict>) | undefined;
}) {
  // Set while the fix commits are being checked, so the checks phase spends no automatic retry: the review's own is
  // still unspent, and the fix commits would not survive one.
  let running = false;
  return {
    running: () => running,
    // The checks phase leaves the run in it: the review is put back as the current phase and the last history entry,
    // which the failure end and the resume read.
    inReview: (review: HistoryEntry) => async (head: string) => {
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
    },
    // What became of the failed checks: the run record, and the one line the review comment carries.
    record: async (record: FixChecksRecord) => {
      const at = new Date().toISOString();
      state.events.push({
        type: "review-fix-checks",
        head: record.head,
        check: record.failure.check,
        command: record.failure.command,
        kind: record.failure.kind,
        repair: record.repair,
        kept: record.kept,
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
    },
  };
}
