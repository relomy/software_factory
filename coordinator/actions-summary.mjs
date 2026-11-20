import { appendFile } from "node:fs/promises";
import { issueNeedsAttention } from "./activity.mjs";
import { TASK_ID } from "./execution-run.mjs";

// Use closed workflow facts. Error strings, paths, report bodies and check output belong in private evidence.
export async function writePublicationSummary({
  taskId,
  state,
  stoppedAt,
  recoverability = "could not be determined",
  next,
  unattended,
  needsAttention = issueNeedsAttention(state),
  env = process.env,
  append = appendFile,
}) {
  if (env.GITHUB_ACTIONS !== "true" || !env.GITHUB_STEP_SUMMARY) return;
  const removal = state?.activity?.sync;
  const attention = state?.activity?.attentionSync;
  const repair =
    state?.activity?.policy === "enabled" &&
    (state.cleanupError ||
      (removal && (removal.operation !== "remove" || !confirmed(removal))) ||
      (attention && !confirmed(attention)) ||
      (needsAttention &&
        (attention?.operation !== "add" || !confirmed(attention))));
  const lines = [
    "### Implementation publication",
    "",
    `Stopped at: ${stoppedAt}`,
    `Exact commit recoverability: ${recoverability}`,
    `Next action: ${next}`,
  ];
  if (repair && typeof taskId === "string" && TASK_ID.test(taskId)) {
    const credential = unattended
      ? ' --unattended --writer-token-file "$FACTORY_WRITER_TOKEN_FILE"'
      : "";
    lines.push(
      "",
      "After confirming the execution stopped, reconcile the issue labels manually on the factory host:",
      "",
      "```sh",
      `node coordinator/cli.mjs repair-activity --task-id ${taskId}${credential}`,
      "```"
    );
  }
  await append(env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n\n`).catch(() =>
    console.error("Could not write the Actions publication summary")
  );
}

const REQUEST_NEXT_ACTION = {
  "no-new-input": "Post a comment on the issue, then reapply the label.",
  "cap-reached": "Start a new task if more work is needed.",
  running: "Inspect the saved execution on the factory host.",
  "human-review": "Continue from the human review handoff.",
  published: "Start a new task if more work is needed.",
  "cleanup-unconfirmed":
    "Verify the execution and all children stopped before requesting again.",
  abandoned: "Start a new task if more work is needed.",
  "unavailable-record": "Inspect the saved record on the factory host.",
  "not-retryable": "Inspect the saved outcome on the factory host.",
  "publication-recovery":
    "Inspect the saved publication outcome on the factory host.",
};

export async function writeRequestSummary({
  code,
  route,
  runId,
  status,
  reason,
  runNumber,
  env = process.env,
  append = appendFile,
}) {
  if (env.GITHUB_ACTIONS !== "true" || !env.GITHUB_STEP_SUMMARY) return;
  const refusal = Object.hasOwn(REQUEST_NEXT_ACTION, code)
    ? code
    : "not-retryable";
  const routeLine = requestRouteLine({
    route,
    code,
    runId,
    status,
    reason,
    runNumber,
  });
  const lines = [
    "### Implementation request",
    "",
    `Route: ${routeLine}`,
    ...(code ? [`Refusal: ${refusal}`] : []),
    `Next action: ${REQUEST_NEXT_ACTION[refusal]}`,
  ];
  await append(env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n\n`).catch(() =>
    console.error("Could not write the Actions request summary")
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const STATUSES = new Set(["needs-human", "checks-failed"]);
const REASONS = new Set([
  "question",
  "invalid-result",
  "pre-existing",
  "setup",
]);

function requestRouteLine({ route, code, runId, status, reason, runNumber }) {
  if (route === undefined && code) route = "refuse";
  if (route === "first") return "first implementation";
  if (route === "recover-publication") return "publication recovery";
  if (route === "retry") {
    const id = UUID.test(runId ?? "") ? runId : "unknown";
    const endedStatus = STATUSES.has(status) ? status : "unknown";
    const endedReason = REASONS.has(reason) ? reason : "unknown";
    const count =
      Number.isInteger(runNumber) && runNumber >= 2 && runNumber <= 3
        ? runNumber
        : 2;
    return `retry of run \`${id}\` (ended \`${endedStatus}\`, \`${endedReason}\`), run ${count} of 3`;
  }
  if (route === "refuse")
    return `refused: \`${Object.hasOwn(REQUEST_NEXT_ACTION, code) ? code : "not-retryable"}\``;
  return "first implementation";
}

function confirmed(sync) {
  return ["confirmed", "unchanged"].includes(sync.status);
}
