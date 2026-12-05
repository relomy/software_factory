// Terminal run reporting: deterministic report text plus an injected, fail-closed issue writer.
//
// The tracker transport is an injected `client` seam, already bound to its repository and credential:
//   client.listComments(issue) -> [{ id, body }]
//   client.createComment(issue, body) -> { id }
//   client.updateComment(issue, id, body) -> { id }
// The reporter itself only enforces the writer-credential policy (credential.ts); it never shells out to
// `gh` and never reads ambient credentials.
import { describeSandboxHooks } from "./sandbox-hooks.mjs";
import { describeSandcastleIgnore } from "./sandcastle-ignore.mjs";
import { RUN_UUID, TASK_ID } from "./execution-run.ts";
import { retryReportLines } from "./retry-text.ts";
import { appendRunReportSummary } from "./run-report-summary.ts";
import { readRunOutcome } from "./run-outcome-read.ts";
import {
  REPORT_MARKER_PREFIX,
  reportMarker,
  createIssueReporter,
} from "./report/issue-reporter.ts";
import { appendStatusExplanation } from "./report/status-explanation.ts";
import { appendVerifiedFacts } from "./report/verified-facts.ts";

export { REPORT_MARKER_PREFIX, reportMarker, createIssueReporter };

function reportRunId(state) {
  if (!state.retryOf) return undefined;
  // Recovery links its own diagnostics after the retry's initial execution.
  const ids = Array.isArray(state.diagnosticsRunIds)
    ? state.diagnosticsRunIds
    : [];
  const firstLink = (Array.isArray(state.events) ? state.events : []).find(
    (event) => event?.type === "diagnostics-linked"
  );
  const [runId] = ids;
  if (
    typeof runId !== "string" ||
    !RUN_UUID.test(runId) ||
    firstLink?.runId !== runId ||
    runId === state.retryOf.runId ||
    ids.indexOf(runId) !== ids.lastIndexOf(runId) ||
    typeof state.taskId !== "string" ||
    !TASK_ID.test(state.taskId)
  )
    throw new Error("Retry report requires its run identity");
  return runId;
}

// Publishes at most one report for an ended run; failures are recorded, never thrown.
export async function reportRun({ report, state }) {
  try {
    const runId = reportRunId(state);
    const body = renderRunReport(state, reportMarker(state.taskId, runId));
    // Without writers nothing is published: the report is kept in state and printed by the CLI.
    if (report.local)
      return { status: "not-published", body, at: new Date().toISOString() };
    const outcome = await report.reporter.publish({
      issue: report.issue,
      taskId: state.taskId,
      ...(runId ? { runId } : {}),
      body,
    });
    return { ...outcome, at: new Date().toISOString() };
  } catch (error) {
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      at: new Date().toISOString(),
    };
  }
}

export function buildRunReport(state) {
  return renderRunReport(state, reportMarker(state.taskId, reportRunId(state)));
}

function renderRunReport(state, marker) {
  const outcome = readRunOutcome(state);
  if (state.publicationNeedsAttention && outcome.status !== "human-review")
    return [
      marker,
      "",
      ...retryReportLines(state),
      `## Factory run ${state.taskId}: ${state.status}`,
      "",
      "Implementation publication requires operator attention. See the Actions job summary for the outcome and next steps.",
      "",
    ].join("\n");
  const technical = outcome.status === "failed";
  const model = state.implementationReport ?? {};
  const lines = [
    marker,
    "",
    ...retryReportLines(state),
    `## Factory run ${state.taskId}: ${state.status}`,
    "",
    ...(state.executionConfig?.modelSelection
      ? [
          `Requested model: ${state.executionConfig.modelSelection.provider} / ${state.executionConfig.modelSelection.model}`,
          `Resolved model observations: ${JSON.stringify((state.history ?? []).some((entry) => entry.modelObservations?.length) ? state.history.flatMap((entry) => entry.modelObservations ?? []) : "unknown")}`,
          "",
        ]
      : []),
  ];

  appendStatusExplanation(lines, state, technical, model);

  appendRunReportSummary(lines, model, state);
  if (model.choices?.length)
    lines.push(
      "",
      "Choices made:",
      ...model.choices.map((choice) => `- ${choice}`)
    );
  if (model.diffSummary)
    lines.push(
      "",
      "Uncommitted edits left in the worktree:",
      "",
      "```",
      model.diffSummary,
      "```"
    );
  if (state.sourceGitChanges?.length)
    lines.push(
      "",
      "Source repository git changes made during a model phase (not restored):",
      "",
      ...state.sourceGitChanges.map((change) => `- ${change}`)
    );
  if (state.sourceGitDiff) {
    const { path, lines: total } = state.sourceGitDiff;
    const hidden = total - (state.sourceGitChanges?.length ?? 0);
    lines.push(
      "",
      `${hidden > 0 ? `... ${hidden} more lines. ` : ""}Full diff (${total} lines) is in the run evidence: ${path}`
    );
  }
  if (state.sourceGitInformational?.length)
    lines.push(
      "",
      "Remote-tracking refs changed in the source repository (informational, e.g. a fetch):",
      "",
      ...state.sourceGitInformational.map((change) => `- ${change}`)
    );
  if (state.sandboxHooks?.outcome === "unavailable")
    lines.push("", describeSandboxHooks(state.sandboxHooks));
  if (state.sandcastleIgnore?.outcome === "present-incomplete")
    lines.push("", describeSandcastleIgnore(state.sandcastleIgnore));
  if (state.findings?.length)
    lines.push(
      "",
      "Findings:",
      ...state.findings.map((finding) => `- ${finding}`)
    );

  appendVerifiedFacts(lines, state);

  lines.push("", "### Phases recorded", "");
  for (const entry of state.history ?? []) {
    lines.push(
      `- ${entry.phase}: ${entry.status}${entry.error ? ` (${entry.error})` : ""}`
    );
    if (entry.continuation)
      lines.push(
        `  - The model was resumed once after ${continuationCause(entry.continuation.kind)} (${entry.continuation.reason}).`
      );
  }
  if (!state.history?.length) lines.push("- none");
  return `${lines.join("\n")}\n`;
}

// What the model's first turn lacked: no block at all, or a block whose content could not be used.
function continuationCause(kind) {
  return kind === "invalid"
    ? "its <factory-result> block could not be used"
    : "its turn had no <factory-result> block";
}
