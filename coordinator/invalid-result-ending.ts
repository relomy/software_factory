// How a run ends when a model phase's result report is still unusable after the resume: which phases end this way,
// and the factory `runTask` calls where these closures were defined, after the saved run is loaded.
import { InvalidResultError } from "./invalid-result-error.ts";
import { persist } from "./run-persistence.ts";
import { finish, reportTargets } from "./run-outcome.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import { postUnparsedReview } from "./publication.ts";
import { sourceGitChangesFrom } from "./source-git-guard.ts";

type UnparsedArgs = Parameters<typeof postUnparsedReview>[0];

interface InvalidResultEndingScope {
  state: SavedRun;
  statePath: string;
  signal?: AbortSignal;
  attributedChecks: (head: string) => Promise<unknown>;
  publication: unknown;
  task: { id: string };
}

// The phases whose result block, still invalid after the resume, ends the run as a fault of the factory (`failed` with
// `invalid-result`) without throwing: the git head is kept and checked first.
const INVALID_RESULT_PHASES = new Set([
  "implementation",
  "correction",
  "review",
]);

export function makeInvalidResultEnding({
  state,
  statePath,
  signal,
  attributedChecks,
  publication,
  task,
}: InvalidResultEndingScope) {
  // The model's result report was unusable after the resume, so a human decides how to continue. The git head, when it
  // moved, is the only thing kept from the phase: it is checked, never corrected, pushed or published. The end is
  // `failed` (`invalid-result`) after ordinary checks errors, which are recorded on the phase's entry (and shown in
  // the report), because the model's unusable report, not the checks, is why the run stopped: the factory could not read
  // it, which is a fault, not a decision for a human.
  const endOnInvalidResult = async (error: InvalidResultError) => {
    if (error.phase === "review") return await endOnUnreadableReview(error);
    if (error.head) {
      state.currentHead = error.head;
      const entry = state.history.findLast(
        (item: { status: string }) => item.status === "invalid-result",
      );
      await persist(statePath, state);
      try {
        await attributedChecks(error.head);
      } catch (checksError) {
        if (signal?.aborted || sourceGitChangesFrom(checksError))
          throw checksError;
        if (!entry)
          throw new Error(
            "The saved run's history holds no invalid-result entry for the checks error; inspect the saved run",
            { cause: checksError },
          );
        entry.checksError =
          checksError instanceof Error
            ? checksError.message
            : String(checksError);
        await persist(statePath, state);
      }
    }
    return await finish(statePath, state, "failed", {
      reasonKind: "invalid-result",
      reason: invalidResultReason(error),
    });
  };

  // A review whose result report was unusable after the resume. The factory's own steps are done on the head the
  // checks passed on, so the end follows git alone: no reviewer commit, and the run still hands off for review
  // (`human-review`, the PR left as it was, the fault flagged in the run record); a reviewer commit, and nobody can tell
  // whether the reviewer meant "done" or "question", so the factory cannot continue (`failed`, the commit kept local,
  // the operator is not asked a question). Either way no final checks, push,
  // PR edit, ready transition or usual review comment happens: they all need the verdict. The raw blocks reach the
  // PR only as the fenced, marker-safe comment of postUnparsedReview.
  const endOnUnreadableReview = async (error: InvalidResultError) => {
    const reviewerCommit = Boolean(error.head);
    if (reviewerCommit) {
      state.currentHead = error.head!;
      await persist(statePath, state);
    }
    const comment = await postUnparsedReview({
      publication: publication as UnparsedArgs["publication"],
      task,
      state,
      reportTarget: reportTargets.get(state),
      raw: joinBlocks(error.blocks) as string,
      error: error.resultError,
    });
    const unreadableReview = { error: error.resultError, comment };
    if (reviewerCommit)
      return await finish(statePath, state, "failed", {
        reasonKind: "invalid-result",
        reason: invalidResultReason(error),
        unreadableReview,
      });
    return await finish(statePath, state, "human-review", {
      findings: [],
      unreadableReview,
    });
  };
  return { endOnInvalidResult };
}

function invalidResultReason(error: InvalidResultError) {
  return `The ${error.phase} phase's <factory-result> block was still invalid after the resume: ${error.resultError}`;
}

// Several blocks are one raw text for the PR comment, each labelled so a reader can tell them apart.
function joinBlocks(blocks: unknown[]) {
  if (blocks.length === 1) return blocks[0];
  return blocks
    .map((block, index) => `Block ${index + 1} of ${blocks.length}:\n${block}`)
    .join("\n\n");
}

export function isInvalidResultEnd(
  error: unknown,
): error is InvalidResultError {
  return (
    error instanceof InvalidResultError &&
    INVALID_RESULT_PHASES.has(error.phase)
  );
}
