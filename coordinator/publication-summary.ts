// The Actions summary facts for a stopped or finished publication: where it stopped, whether its commit is recoverable, and what to do next.
import { hostGit } from "./host-git.ts";
import {
  publicationIntent,
  publicationRecoveryProblem,
} from "./recovery-classification.ts";
import {
  reopenRunRepository,
  type RunRepositoryMetadata,
} from "./run-repository.ts";

interface PublicationState {
  currentHead?: string;
  runRepository?: { currentHead?: string };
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
    reopenRunRepository(state.runRepository as RunRepositoryMetadata, {
      git: hostGit,
      full: false,
      retainedRef:
        state.currentHead === intent.commit ? intent.retainedRef : undefined,
    });
    return "available";
  } catch {
    return "unavailable for recovery in the recorded run repository";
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
  const stoppedAt =
    state.failedPhase ?? state.failedStage ?? state.history?.at(-1)?.phase;
  const knownPhase = [
    "repository-initialization",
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
      : state.status === "human-review"
        ? "completed"
        : knownPhase
          ? stoppedAt
          : "before completion",
    recoverability,
    next: state.publicationRecovered
      ? "Request Review on the draft pull request."
      : state.status === "human-review"
        ? "See the pull request for the outcome."
        : "Inspect the coordinator log for the saved outcome.",
  };
}
