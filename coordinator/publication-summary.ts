// The Actions summary facts for a stopped or finished publication: where it stopped, whether its commit is recoverable, and what to do next.
import { hostGit } from "./host-git.ts";
import { CLEANED_REFUSAL, isCleanedCheckout } from "./cleaned-checkout.ts";
import {
  publicationIntent,
  publicationRecoveryProblem,
} from "./recovery-classification.ts";
import { reopenRunRepository } from "./run-repository.ts";
import { readRunOutcome } from "./run-outcome-read.ts";
import { WORKFLOW_FILES_NEED_HUMAN } from "./workflow-files-need-human.ts";
import type { StopSignal } from "./run-abort.ts";

interface PublicationState {
  currentHead?: string;
  runRepository?: { currentHead?: string; repositoryPath?: string };
  publication?: { commit?: string; pullRequest?: unknown };
  publicationNeedsAttention?: boolean;
  publicationRecovered?: boolean;
  failedPhase?: string;
  failedStage?: string;
  report?: { status?: string };
  history?: { phase?: string }[];
  status?: string;
  stopSignal?: StopSignal;
}

export function retainedPublicationCommit(state: PublicationState) {
  const intent = publicationIntent(state);
  if (!intent) return "could not be determined";
  if (
    state.runRepository?.currentHead !== state.currentHead ||
    (state.currentHead !== intent.commit &&
      state.currentHead !== state.publication?.commit)
  )
    return "unavailable for recovery";
  try {
    reopenRunRepository(state.runRepository, {
      git: hostGit,
      full: false,
      retainedRef:
        state.currentHead === intent.commit ? intent.retainedRef : undefined,
    });
    return "available";
  } catch {
    const path = state.runRepository?.repositoryPath;
    return typeof path === "string" && isCleanedCheckout(path)
      ? `unavailable for recovery: ${CLEANED_REFUSAL}`
      : "unavailable for recovery in the recorded run repository";
  }
}

// A publication left unfinished: where it stopped and what resumes it. A run a signal stopped has no blocker to resolve.
function unfinishedPublication(
  state: PublicationState,
  recoverability: string,
) {
  const recoverable =
    recoverability === "available" && !publicationRecoveryProblem(state);
  const inspect =
    "Inspect the saved run and restore retained storage if needed before requesting recovery.";
  if (state.stopSignal)
    return {
      stoppedAt: "cancelled before it finished",
      recoverability,
      next: recoverable
        ? "Reapply agent:implement if the work is still wanted; that resumes publication."
        : inspect,
    };
  return {
    stoppedAt:
      state.failedPhase === "publication"
        ? "branch or draft pull request publication"
        : state.report?.status === "failed" &&
            state.publication?.pullRequest &&
            !state.failedPhase &&
            !state.failedStage
          ? "outcome reporting"
          : "checks before publication",
    recoverability,
    next: recoverable
      ? "Resolve the blocker in the coordinator log, then reapply agent:implement."
      : inspect,
  };
}

export function publicationSummary(state: PublicationState) {
  const recoverability = retainedPublicationCommit(state);
  if (state.publicationNeedsAttention)
    return unfinishedPublication(state, recoverability);
  if (state.failedStage === WORKFLOW_FILES_NEED_HUMAN)
    return {
      stoppedAt:
        "branch publication: the commit changes .github/workflows/, which the GitHub App cannot write",
      recoverability,
      next: "Publish the retained commit under your own GitHub identity with the steps in the issue report.",
    };
  const stoppedAt =
    state.failedPhase ?? state.failedStage ?? state.history?.at(-1)?.phase;
  const humanReview = readRunOutcome(state).status === "human-review";
  const knownPhase = [
    "repository-initialization",
    "branch-reservation",
    "setup",
    "implementation",
    "checks",
    "correction",
    "review",
    "final-checks",
  ].includes(stoppedAt as string);
  return {
    stoppedAt: state.publicationRecovered
      ? "draft publication and outcome reporting"
      : humanReview
        ? "completed"
        : knownPhase
          ? stoppedAt
          : "before completion",
    recoverability,
    next: state.publicationRecovered
      ? "Request Review on the draft pull request."
      : humanReview
        ? "See the pull request for the outcome."
        : "Inspect the coordinator log for the saved outcome.",
  };
}
