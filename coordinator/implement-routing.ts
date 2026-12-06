import {
  publicationIntent,
  publicationRecoveryProblem,
} from "./recovery-classification.ts";
import { retryProblem } from "./retry.ts";
import type {
  RetryBasis,
  RetryCandidate,
  RetryRefusalCode,
  RetryTask,
} from "./retry.ts";

// `code?: undefined` on the non-refuse routes lets `needsCurrentTask` read
// `decision.code` without narrowing on `route` first.
export type RouteDecision =
  | { route: "first"; code?: undefined }
  | { route: "recover-publication"; code?: undefined }
  | { route: "retry"; basis: RetryBasis; code?: undefined }
  | {
      route: "refuse";
      code: RetryRefusalCode | "publication-recovery";
      message: string;
    };

const REFUSAL_MESSAGES = {
  running:
    "The implementation task is already running; inspect its saved state before reapplying the request.",
  "human-review":
    "The implementation is complete and awaiting human review; start a new task if more work is needed.",
  published:
    "The implementation is already published; start a new task if more work is needed.",
  "cleanup-unconfirmed":
    "Execution termination is unconfirmed; verify the execution stopped before requesting a new run.",
  abandoned:
    "The saved execution was abandoned; start a new task if more work is needed.",
  "unavailable-record":
    "The saved implementation record is not eligible for retry; inspect it on the factory host.",
  "not-retryable":
    "The saved implementation outcome is not eligible for retry; inspect it on the factory host.",
  "cap-reached":
    "This task has reached its limit of 3 total runs; start a new task if more work is needed.",
  "no-new-input":
    "No new input to act on; post a comment on the issue, then reapply the label.",
};

export function routeImplementRequest(
  saved?: RetryCandidate,
  { task }: { task?: RetryTask } = {}
): RouteDecision {
  if (saved === undefined) return { route: "first" };
  if (publicationIntent(saved)) {
    const message = publicationRecoveryProblem(saved);
    return message
      ? { route: "refuse", code: "publication-recovery", message }
      : { route: "recover-publication" };
  }
  const result = retryProblem(saved, { task });
  return result.refusal
    ? {
        route: "refuse",
        code: result.refusal,
        message:
          REFUSAL_MESSAGES[result.refusal] ?? REFUSAL_MESSAGES["not-retryable"],
      }
    : { route: "retry", basis: result.basis };
}

export function needsCurrentTask(decision: RouteDecision): boolean {
  return decision.route === "retry" || decision.code === "no-new-input";
}
