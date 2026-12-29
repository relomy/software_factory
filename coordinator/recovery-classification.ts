export interface RecordedEvent {
  type?: string;
  operation?: string;
  reportOnly?: boolean;
  commit?: string;
  branch?: string;
  base?: string;
  retainedRef?: string;
  at?: string;
  reason?: string;
  attestation?: { evidence?: string };
  prior?: { outcome?: string; phase?: string; error?: string };
}

/** The fields of a saved run state that the recovery classifications read. */
export interface RecoveryState {
  status?: string;
  failedPhase?: string;
  events?: RecordedEvent[];
  history?: Array<{ phase?: string }>;
  readonly runRepository?: { status?: string; currentHead?: string };
  implementationReport?: unknown;
  sourceAssociation?: unknown;
  sourceGitDiff?: unknown;
  pullRequestReview?: unknown;
  cleanupError?: unknown;
  publication?: { pullRequest?: unknown; commit?: string };
  report?: { status?: string };
  currentHead?: string;
  publicationNeedsAttention?: boolean;
}

/** The operator's recorded decision to abandon a saved execution (see abandon.ts), if any. */
export function operatorAbandonment(state?: RecoveryState) {
  return Array.isArray(state?.events)
    ? state.events.find(isOperatorAbandonment)
    : undefined;
}

/** Whether a saved event is the operator's abandonment decision. */
export function isOperatorAbandonment(event: unknown): boolean {
  return (
    typeof event === "object" &&
    event !== null &&
    "type" in event &&
    event.type === "operator-abandoned"
  );
}

/**
 * Classifies a saved state for `--resume-checks`. Pure: it only reads the state.
 * A run that stopped mid-run is `running` or `failed` with a recorded run repository; it is
 * `interrupted` (resumable at checks) unless `unrecoverable` names why it is not. The reasons are
 * checked in order: initialization incomplete, implementation result missing, source-git change.
 * An operator-abandoned run is never interrupted. Anything else (including a legacy run without a run
 * repository) is neither.
 */
export function classifyRecovery(state: RecoveryState) {
  if (operatorAbandonment(state))
    return {
      interrupted: false,
      unrecoverable: "the execution was abandoned by the operator",
    };
  const midRun =
    state.runRepository &&
    (state.status === "running" || state.status === "failed");
  if (!midRun) return { interrupted: false, unrecoverable: undefined };
  const unrecoverable =
    state.runRepository.status !== "initialized"
      ? "its initialization did not complete"
      : !state.implementationReport
        ? "the implementation result was never recorded (any work stays in the repository)"
        : state.sourceGitDiff
          ? "an unexpected source-git change ended the run"
          : undefined;
  return { interrupted: unrecoverable === undefined, unrecoverable };
}

export function publicationIntent(state?: RecoveryState) {
  return Array.isArray(state?.events)
    ? state.events.findLast((event) => event?.type === "publication-started")
    : undefined;
}

export function isReportOnlyRecovery(state: RecoveryState) {
  return (
    state.history?.some((entry) => entry.phase === "review") &&
    state.publication?.pullRequest &&
    state.publication?.commit === state.currentHead &&
    (state.status === "human-review" ||
      state.events?.some(
        (event) =>
          event?.type === "resume" &&
          event.operation === "publication" &&
          event.reportOnly,
      ))
  );
}

export function publicationRecoveryProblem(state: RecoveryState) {
  const intent = publicationIntent(state);
  const reported = (
    ["published", "updated", "already-current"] as Array<string | undefined>
  ).includes(state.report?.status);
  const reportOnly = isReportOnlyRecovery(state);
  if (
    !intent ||
    !state.implementationReport ||
    !state.sourceAssociation ||
    state.pullRequestReview ||
    state.sourceGitDiff ||
    state.cleanupError ||
    operatorAbandonment(state) ||
    !(
      ["failed", "checks-failed", "human-review"] as Array<string | undefined>
    ).includes(state.status) ||
    (state.history?.some((entry) => entry.phase === "review") && !reportOnly) ||
    (state.status === "human-review" && reported)
  )
    return "Saved run has no eligible unfinished implementation publication; inspect its recorded outcome";
  if (
    state.runRepository?.status !== "initialized" ||
    !/^[a-f0-9]{40}$/u.test(state.currentHead ?? "") ||
    (!reportOnly && state.currentHead !== intent.commit) ||
    state.currentHead !== state.runRepository.currentHead
  )
    return "The exact publication commit is unavailable in the saved run; inspect and restore its retained storage";
  return undefined;
}

export function publicationNeedsOperator(state: RecoveryState) {
  if (state.publicationNeedsAttention) return true;
  // Older records entered the publisher directly from checks and had no separate attention projection.
  return (
    state.status === "failed" &&
    state.failedPhase === "checks" &&
    !state.history?.some((entry) => entry.phase === "review") &&
    Boolean(publicationIntent(state)) &&
    !operatorAbandonment(state)
  );
}
