import { RUN_UUID } from "./execution-run.ts";

const REASONS = new Map([
  [
    "needs-human",
    new Set(["question", "blocked", "invalid-pr-text", "invalid-result"]),
  ],
  ["checks-failed", new Set(["pre-existing", "setup"])],
]);
const COMMIT = /^[0-9a-f]{40}$/u;

export function closedRetryFacts({ runId, status, reason, runNumber }) {
  return {
    runId:
      typeof runId === "string" && RUN_UUID.test(runId) ? runId : "unknown",
    status: REASONS.has(status) ? status : "unknown",
    reason: REASONS.get(status)?.has(reason) ? reason : "unknown",
    runNumber: [2, 3].includes(runNumber) ? runNumber : "unknown",
  };
}

export function savedRetryFacts(state) {
  const previous = state.retryOf;
  const retryEvent = (Array.isArray(state.events) ? state.events : []).find(
    (event) => event?.type === "retry"
  );
  return {
    runId: previous.runId,
    status: previous.status,
    reason:
      previous.status === "checks-failed"
        ? retryEvent?.basis
        : previous.reasonKind,
    runNumber: state.runNumber,
    previousImplementationEdited:
      retryEvent?.previousImplementationEdited === true,
  };
}

export function retryReportLines(state) {
  if (!state?.retryOf) return [];
  const facts = savedRetryFacts(state);
  const { runId, status, reason, runNumber } = closedRetryFacts(facts);
  const commit =
    typeof state.startingCommit === "string" &&
    COMMIT.test(state.startingCommit)
      ? state.startingCommit
      : "unknown";
  const editNote = facts.previousImplementationEdited
    ? " Its edits were not carried over."
    : "";
  return [
    `Retry of run ${runId} (ended ${status}/${reason})`,
    "",
    `This run started fresh from \`main\` at \`${commit}\`; nothing from the previous run was carried over. Run ${runNumber} of 3. The previous run's record was archived in the factory state directory and its run repository was left untouched; its report above is unchanged.${editNote}`,
    "",
  ];
}
