import { appendFile } from "node:fs/promises";
import {
  describeActivityTarget,
  issueNeedsAttention,
  publishedPullRequestNumber,
  publishedPullRequestRepository,
  pullRequestTarget,
  savedActivityTarget,
} from "./activity.ts";
import { TASK_ID } from "./execution-run.ts";
import {
  closedRefusalCode,
  REQUEST_NEXT_ACTION,
  type RefusalCode,
} from "./request-refusal.ts";
import { closedRetryFacts } from "./retry-text.ts";
import { runRecordOutputLine } from "./run-record.ts";
import type { RunRecord } from "./run-record.ts";

/** What a summary reads of one label sync's saved outcome. */
interface SyncFacts {
  operation?: string;
  status?: string;
}

/** What `writePublicationSummary` reads of a saved state. */
export interface PublicationSummaryState {
  publicationNeedsAttention?: unknown;
  status?: string;
  cleanupError?: unknown;
  sourceAssociation?: unknown;
  activityTarget?: unknown;
  publication?: unknown;
  /** The receiver's automatic review follows the run's end, so the pull request keeps `agent:in-progress` on purpose. */
  automaticReviewFollows?: unknown;
  activity?: {
    managesAttention?: unknown;
    policy?: string;
    sync?: SyncFacts;
    attentionSync?: SyncFacts;
    pullRequestSync?: SyncFacts;
    pullRequestAttentionSync?: SyncFacts;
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
  /** What stopped the run's unattended GitHub access; after a 403 it holds the refused call and GitHub's reason. */
  stopReason?: unknown;
}

// Use closed workflow facts. Error strings, paths, report bodies and check output belong in private evidence. The one
// GitHub text here is a 403's reason, which the writer session scrubbed and capped (`forbiddenDetail`, #987).
export async function writePublicationSummary({
  taskId,
  state,
  stoppedAt,
  recoverability = "could not be determined",
  next,
  needsAttention = issueNeedsAttention(state),
  stopReason,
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
  const refusal = (stopReason as { githubRefusal?: unknown } | undefined)
    ?.githubRefusal;
  const lines = [
    "### Implementation publication",
    "",
    `Stopped at: ${stoppedAt}`,
    // A code span, so GitHub's text cannot render as a link or a mention.
    ...(typeof refusal === "string"
      ? [`GitHub refused (HTTP 403): \`${refusal.replaceAll("`", "'")}\``]
      : []),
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
    const target = savedActivityTarget(state);
    const where = target ? ` on ${describeActivityTarget(target)}` : "";
    lines.push(
      "",
      `After \`status\` shows execution \`${taskId}\` ended (or after \`abandon\`), remove its stale \`agent:in-progress\` label${where} in GitHub${attentionLabel}.`,
    );
  }
  const pullRequest = pullRequestRepair(state, needsAttention);
  if (pullRequest && typeof taskId === "string" && TASK_ID.test(taskId))
    lines.push(
      "",
      `After \`status\` shows execution \`${taskId}\` ended (or after \`abandon\`), also correct the pull request it published: ${pullRequest} in GitHub.`,
    );
  await append(env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n\n`).catch(() =>
    console.error("Could not write the Actions publication summary"),
  );
}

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

// A refusal the summary words plainly, from closed text only.
const REFUSAL_SUMMARY_LINE: Partial<Record<RefusalCode, string>> = {
  "model-not-allowed":
    "Refused: the request's `Model:` entry is not on the allowlist.",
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
}: RequestSummary) {
  if (env.GITHUB_ACTIONS !== "true" || !env.GITHUB_STEP_SUMMARY) return;
  const refusal = closedRefusalCode(code);
  const summaryLine = REFUSAL_SUMMARY_LINE[refusal];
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
    ...(summaryLine ? [summaryLine] : []),
    `Next action: ${REQUEST_NEXT_ACTION[refusal]}`,
  ];
  await append(env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n\n`).catch(() =>
    console.error("Could not write the Actions request summary"),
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
  if (route === "refuse") return `refused: \`${closedRefusalCode(code)}\``;
  return "unknown route";
}

// The labels an Implement run failed to settle on the pull request it published, worded for the operator, or undefined
// when they settled. Its `agent:in-progress` is meant to stay on while the automatic review that follows is to come.
function pullRequestRepair(
  state: PublicationSummaryState | null | undefined,
  needsAttention: boolean,
) {
  const activity = state?.activity;
  const issue = savedActivityTarget(state);
  const number = publishedPullRequestNumber(state ?? {});
  if (activity?.policy !== "enabled" || issue?.kind !== "issue") return;
  if (number === undefined) return;
  const removal = activity.pullRequestSync;
  const attention = activity.pullRequestAttentionSync;
  const staleInProgress =
    removal &&
    (!confirmed(removal) ||
      (removal.operation !== "remove" &&
        state?.automaticReviewFollows !== true));
  const staleAttention = needsAttention
    ? !attention || attention.operation !== "add" || !confirmed(attention)
    : attention !== undefined && !confirmed(attention);
  if (!staleInProgress && !staleAttention) return;
  const where = describeActivityTarget(
    pullRequestTarget(
      publishedPullRequestRepository(state ?? {}) ?? issue.repo,
      number,
    ),
  );
  return [
    staleInProgress
      ? `remove its stale \`agent:in-progress\` label on ${where}`
      : undefined,
    staleAttention
      ? needsAttention
        ? `add \`agent:needs-attention\` on ${where}`
        : `remove any stale \`agent:needs-attention\` label on ${where}`
      : undefined,
  ]
    .filter(Boolean)
    .join(" and ");
}

function confirmed(sync: SyncFacts) {
  return ["confirmed", "unchanged"].includes(sync.status as string);
}

/** Whether this process writes a `run-record` line to `GITHUB_OUTPUT`: only under Actions, with the summary flag. This
 * repository's workflow sets neither the flag nor a job output, so there it writes nothing; the job output is the
 * factory_ops receiver's (relomy/factory_ops#148). */
function jobOutputPath(env: NodeJS.ProcessEnv) {
  return env.FACTORY_ACTIONS_SUMMARY === "1" &&
    env.GITHUB_ACTIONS === "true" &&
    env.GITHUB_OUTPUT
    ? env.GITHUB_OUTPUT
    : undefined;
}

/** How a run hands its record to the job output; the process entry point wraps `writeRunRecordOutput` to learn whether
 * the engine wrote one. */
export type WriteRunRecord = (record: RunRecord) => Promise<unknown>;

/** Writes the run record as the `run-record` job output, and resolves to whether the line was written. A failure to
 * write is reported and changes nothing else: not the run's outcome, not its exit code. */
export async function writeRunRecordOutput(
  record: RunRecord,
  { env = process.env, append = appendFile }: SummaryTarget = {},
): Promise<boolean> {
  const path = jobOutputPath(env);
  if (!path) return false;
  try {
    await append(path, `${runRecordOutputLine(record)}\n`);
    return true;
  } catch {
    console.error("Could not write the run record job output");
    return false;
  }
}

/** For the process entry point: when the engine wrote no record (`recordWritten` is false), the run ended before it
 * saved one (a refusal, a 403, a crash), so the output carries a record from the request and the exit code alone. The
 * record is built only when it will be written. */
export async function writeFallbackRunRecordOutput(
  buildRecord: () => RunRecord,
  { recordWritten, ...target }: SummaryTarget & { recordWritten: boolean },
) {
  if (recordWritten || !jobOutputPath(target.env ?? process.env)) return;
  const record = buildRecord();
  if (record.operation) await writeRunRecordOutput(record, target);
}
