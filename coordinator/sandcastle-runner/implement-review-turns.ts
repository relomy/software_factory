// What the implement run's review (ADR 0021) adds to the turns it shares with a pull request review: the check turn
// that follows the list of the issue's points, and its findings prompt. Also the arguments of the fix prompts that offer
// the description, which both reviews use. Private to `coordinator/sandcastle-runner/`.
import { prReviewFollowUp } from "../prompts.ts";
import {
  resumeFailure,
  type Evidence,
  type ResultRead,
} from "./turn-evidence.ts";

type Arguments = Record<string, string | null | undefined> | undefined;

/** The check turn: the session that listed the points is resumed to check the change against them. Returns the turn
 * and what it wrote. A turn that fails is a failure of the phase, and one that wrote nothing would read as every point
 * met. The run's own abort ends the phase as it does in any turn. */
export async function runCheckTurn<Turn extends { stdout: string }>({
  resume,
  textOf,
  followUp,
  checks,
  signal,
  firstRead,
  firstEvidence,
}: {
  // Resumes the list turn's session with a prompt.
  resume: (prompt: string) => Promise<Turn>;
  textOf: (turn: Turn) => string;
  followUp: Arguments;
  checks: readonly string[];
  signal: AbortSignal | undefined;
  firstRead: ResultRead;
  firstEvidence: Evidence | undefined;
}) {
  let turn: Turn;
  try {
    turn = await resume(
      await prReviewFollowUp("implement-review-check", {
        checks,
        values: {
          baseCommit: followUp?.baseCommit,
          currentPrTitle: followUp?.currentPrTitle,
          currentPrBody: followUp?.currentPrBody,
          browserValidation: followUp?.browserValidation,
        },
      }),
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    throw resumeFailure(error, firstRead, firstEvidence);
  }
  const text = textOf(turn).trim();
  if (!text) throw new Error("The review's check wrote nothing");
  return { turn, text };
}

/** The findings prompt: the pull request review's list prompt, given the standards review. */
export const findingsPrompt = (standardsReview: string | null | undefined) =>
  prReviewFollowUp("implement-review-findings", {
    values: { standardsReview },
  });

/** The arguments of a fix prompt that offers the description (either review's) that the runner does not fill itself. */
export const fixArguments = (followUp: Arguments) => ({
  prTemplate: followUp?.prTemplate,
});
