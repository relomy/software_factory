// The Actions summary facts for a stopped or finished publication: where it stopped, whether its commit is recoverable, and what to do next.
import { existsSync } from "node:fs";
import { hostGit } from "./host-git.ts";
import {
  publicationIntent,
  publicationRecoveryProblem,
} from "./recovery-classification.ts";
import { reopenRunRepository } from "./run-repository.ts";
import { readRunOutcome } from "./run-outcome-read.ts";
import { WORKFLOW_FILES_NEED_HUMAN } from "./workflow-files-need-human.ts";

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
    // `prune --remove-checkouts` removes the checkout of a published run more than 5 days after it ended.
    return typeof path === "string" && !existsSync(path)
      ? "unavailable for recovery: the run repository no longer exists (removed by `prune --remove-checkouts`)"
      : "unavailable for recovery in the recorded run repository";
  }
}

export function publicationSummary(state: PublicationState) {
  const recoverability = retainedPublicationCommit(state);
  if (state.publicationNeedsAttention)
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
      next:
        recoverability === "available" && !publicationRecoveryProblem(state)
          ? "Resolve the blocker in the coordinator log, then reapply agent:implement."
          : "Inspect the saved run and restore retained storage if needed before requesting recovery.",
    };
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
