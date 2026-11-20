export function retryReportLines(state) {
  if (!state?.retryOf) return [];
  const previous = state.retryOf;
  const retryEvent = (state.events ?? []).find(
    (event) => event?.type === "retry"
  );
  const basis =
    previous.reasonKind ??
    (previous.status === "checks-failed" &&
    ["pre-existing", "setup"].includes(retryEvent?.basis)
      ? retryEvent.basis
      : "unknown");
  const editNote = retryEvent?.previousImplementationEdited
    ? " Its edits were not carried over."
    : "";
  return [
    `Retry of run ${previous.runId} (ended ${previous.status}/${basis})`,
    "",
    `This run started fresh from \`main\` at \`${state.startingCommit}\`; nothing from the previous run was carried over. Run ${state.runNumber} of 3. The previous run's record was archived in the factory state directory and its run repository was left untouched; its report above is unchanged.${editNote}`,
    "",
  ];
}
