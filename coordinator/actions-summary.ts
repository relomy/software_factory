import { appendFile } from "node:fs/promises";
import { issueNeedsAttention } from "./activity.ts";
import { TASK_ID } from "./execution-run.ts";
import { closedRetryFacts } from "./retry-text.ts";

/** What a summary reads of one label sync's saved outcome. */
interface SyncFacts {
  operation?: string;
  status?: string;
}

/** What `writePublicationSummary` reads of a saved state. */
interface PublicationSummaryState {
  publicationNeedsAttention?: unknown;
  status?: string;
  cleanupError?: unknown;
  activity?: {
    managesAttention?: unknown;
    policy?: string;
    sync?: SyncFacts;
    attentionSync?: SyncFacts;
  } | null;
}

/** The arguments both writers share: where the summary goes, injected by tests. */
interface SummaryTarget {
  env?: NodeJS.ProcessEnv;
  append?: (path: string, data: string) => Promise<unknown>;
}

interface PublicationSummary extends SummaryTarget {
  taskId?: unknown;
  state?: PublicationSummaryState | null;
  stoppedAt?: string;
  recoverability?: string;
  next?: string;
  needsAttention?: boolean;
}

// Use closed workflow facts. Error strings, paths, report bodies and check output belong in private evidence.
export async function writePublicationSummary({
  taskId,
  state,
  stoppedAt,
  recoverability = "could not be determined",
  next,
  needsAttention = issueNeedsAttention(state),
  env = process.env,
  append = appendFile,
}: PublicationSummary) {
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
    // The labels never gate execution (ADR 0007), so correcting them is a manual edit in GitHub.
    const attentionLabel = needsAttention
      ? " and add `agent:needs-attention`"
      : attention
        ? " and any stale `agent:needs-attention` label"
        : "";
    lines.push(
      "",
      `After \`status\` shows execution \`${taskId}\` ended (or after \`abandon\`), remove its stale \`agent:in-progress\` label in GitHub${attentionLabel}.`
    );
  }
  await append(env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n\n`).catch(() =>
    console.error("Could not write the Actions publication summary")
  );
}

const REQUEST_NEXT_ACTION: Record<string, string> = {
  "no-new-input": "Post a comment on the issue, then reapply the label.",
  "cap-reached": "Start a new task if more work is needed.",
  running: "Inspect the saved execution on the factory host.",
  "human-review": "Continue from the human review handoff.",
  published: "Start a new task if more work is needed.",
  "cleanup-unconfirmed":
    "Verify the execution and all children stopped before requesting again.",
  abandoned: "Start a new task if more work is needed.",
  "unavailable-record": "Inspect the saved record on the factory host.",
  "routing-input-unavailable":
    "Inspect the routing diagnostic on the factory host.",
  "not-retryable": "Inspect the saved outcome on the factory host.",
  "publication-recovery":
    "Inspect the saved publication outcome on the factory host.",
};

/** The closed request facts; the callers pass partial records (route and code only, or a retry's run facts). */
interface RequestFacts {
  code?: string;
  route?: string;
  runId?: unknown;
  status?: string;
  reason?: string | null;
  runNumber?: unknown;
}

type RequestSummary = RequestFacts & SummaryTarget;

export async function writeRequestSummary({
  code,
  route,
  runId,
  status,
  reason,
  runNumber,
  env = process.env,
  append = appendFile,
}: RequestSummary) {
  if (env.GITHUB_ACTIONS !== "true" || !env.GITHUB_STEP_SUMMARY) return;
  const refusal = Object.hasOwn(REQUEST_NEXT_ACTION, code!)
    ? code!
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

function requestRouteLine({
  route,
  code,
  runId,
  status,
  reason,
  runNumber,
}: RequestFacts) {
  if (route === undefined && code) route = "refuse";
  if (route === "first") return "first implementation";
  if (route === "recover-publication") return "publication recovery";
  if (route === "retry") {
    const {
      runId: id,
      status: endedStatus,
      reason: endedReason,
      runNumber: count,
    } = closedRetryFacts({ runId, status, reason, runNumber });
    return `retry of run \`${id}\` (ended \`${endedStatus}\`, \`${endedReason}\`), run ${count} of 3`;
  }
  if (route === "refuse")
    return `refused: \`${Object.hasOwn(REQUEST_NEXT_ACTION, code!) ? code : "not-retryable"}\``;
  return "unknown route";
}

function confirmed(sync: SyncFacts) {
  return ["confirmed", "unchanged"].includes(sync.status as string);
}
