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

function confirmed(sync) {
  return ["confirmed", "unchanged"].includes(sync.status);
}
