// Terminal run reporting: deterministic report text plus an injected, fail-closed issue writer.
//
// The tracker transport is an injected `client` seam, already bound to its repository and credential:
//   client.listComments(issue) -> [{ id, body }]
//   client.createComment(issue, body) -> { id }
//   client.updateComment(issue, id, body) -> { id }
// The reporter itself only enforces the writer-credential policy (`writer-session.ts`); it never shells out to
// `gh` and never reads ambient credentials.
import { inertItem, neutralizeMentions } from "./mentions.ts";
import { describeSandboxHooks } from "./sandbox-hooks.ts";
import { describeSandcastleIgnore } from "./sandcastle-ignore.ts";
import { RUN_UUID, TASK_ID } from "./execution-run.ts";
import { retryReportLines } from "./retry-text.ts";
import type { RetriedRecord } from "./retry-text.ts";
import { appendRunReportSummary } from "./run-report-summary.ts";
import { readRunOutcome } from "./run-outcome-read.ts";
import {
  REPORT_MARKER_PREFIX,
  reportMarker,
  createIssueReporter,
} from "./report/issue-reporter.ts";
import { appendStatusExplanation } from "./report/status-explanation.ts";
import { appendVerifiedFacts } from "./report/verified-facts.ts";
import { errorMessageText } from "./error-output.ts";
import { humanSummaryLines } from "./report/human-summary.ts";
import { composeRunRecord } from "./run-record.ts";
import {
  collapsed,
  modelCommandsSection,
  modelSelectionSection,
  renderRunComment,
  timesLine,
  tokensLine,
} from "./run-comment.ts";
import type { ModelCommandsRecord } from "./model-commands.ts";
import type { RunCommentSection } from "./run-comment.ts";

export { REPORT_MARKER_PREFIX, reportMarker, createIssueReporter };
export {
  exploreOutcomeAndAction,
  exploreSummaryLines,
  humanSummaryLines,
} from "./report/human-summary.ts";

/** Where a run's report goes: kept in state, or published to an issue through the injected reporter. */
export type ReportTarget =
  | { local: true }
  | {
      repo?: string;
      issue?: number;
      reporter: ReturnType<typeof createIssueReporter>;
    };

type StatusState = Parameters<typeof appendStatusExplanation>[1];
type FactsState = Parameters<typeof appendVerifiedFacts>[1];

/** A recorded phase: what each section reads of it, and what the report reads itself. */
type ReportEntry = NonNullable<StatusState["history"]>[number] &
  NonNullable<FactsState["history"]>[number] & {
    error?: string;
    continuation?: { kind: string; reason: string };
    correctionTurn?: { kind: string; reason: string };
    result?: { prTextNormalizations?: string[] };
    modelObservations?: unknown[];
    modelCommands?: ModelCommandsRecord[];
  };

/** The fields of the ended run the report reads itself; its sections read the rest. */
interface ReportFields {
  taskId: string;
  diagnosticsRunIds?: unknown[];
  events?: { type?: string; base?: string; commit?: string; runId?: unknown }[];
  publicationNeedsAttention?: boolean;
  implementationReport?: {
    choices?: string[];
    diffSummary?: string | null;
    summary?: string | null;
    edited?: boolean;
  } | null;
  executionConfig?: {
    modelSelection?: { provider: string; model: string };
    modelSelectionSource?: string;
  } | null;
  history?: ReportEntry[];
  sourceGitChanges?: string[];
  sourceGitDiff?: { path: string; lines: number };
  sourceGitInformational?: string[];
  sandboxHooks?: { outcome: string; [detail: string]: unknown } | null;
  sandcastleIgnore?: { outcome: string; [detail: string]: unknown } | null;
  findings?: string[];
}

/** An ended run: a retried record saves `retryOf` and `runNumber` together. */
export type RunReportState = Omit<
  StatusState &
    FactsState &
    Parameters<typeof appendRunReportSummary>[2] &
    ReportFields,
  "history" | "events"
> &
  ReportFields &
  ({ retryOf?: null } | Omit<RetriedRecord, "events">);

function reportRunId(state: RunReportState) {
  if (!state.retryOf) return undefined;
  // Recovery links its own diagnostics after the retry's initial execution.
  const ids = Array.isArray(state.diagnosticsRunIds)
    ? state.diagnosticsRunIds
    : [];
  const firstLink = (Array.isArray(state.events) ? state.events : []).find(
    (event) => event?.type === "diagnostics-linked",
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
export async function reportRun({
  report,
  state,
}: {
  report: ReportTarget;
  state: RunReportState;
}) {
  try {
    const runId = reportRunId(state);
    const body = renderRunReport(
      state,
      reportMarker(state.taskId, runId),
      process.env,
    );
    // Without writers nothing is published: the report is kept in state and printed by the CLI.
    if ("local" in report)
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
      error: errorMessageText(error),
      at: new Date().toISOString(),
    };
  }
}

type ReportEnv = Record<string, string | undefined>;

// The environment names the Actions run; the caller passes it, so a report is a function of its inputs.
export function buildRunReport(state: RunReportState, env: ReportEnv = {}) {
  return renderRunReport(
    state,
    reportMarker(state.taskId, reportRunId(state)),
    env,
  );
}

function renderRunReport(
  state: RunReportState,
  marker: string,
  env: ReportEnv,
) {
  const outcome = readRunOutcome(state);
  // A run a signal stopped during publication reads as cancelled: its action already says what resumes it.
  if (
    state.publicationNeedsAttention &&
    outcome.status !== "human-review" &&
    !state.stopSignal
  )
    return composeReport(marker, state, env, {
      sections: [
        [
          "What happened",
          [
            "Implementation publication requires operator attention. See the Actions job summary for the outcome and next steps.",
          ],
        ],
      ],
      attention: true,
    });
  const technical = outcome.status === "failed";
  const model = state.implementationReport ?? {};
  const explanation: string[] = [];
  appendStatusExplanation(explanation, state, technical, model);

  const summaries: string[] = [];
  appendRunReportSummary(summaries, model, state);
  if (model.choices?.length)
    summaries.push(
      "",
      "Choices made:",
      ...model.choices.map((choice) => inertItem(choice)),
    );
  if (model.diffSummary)
    summaries.push(
      "",
      "Uncommitted edits left in the worktree:",
      "",
      "```",
      model.diffSummary,
      "```",
    );
  if (state.sourceGitChanges?.length)
    summaries.push(
      "",
      "Source repository git changes made during a model phase (not restored):",
      "",
      ...state.sourceGitChanges.map((change) => `- ${change}`),
    );
  if (state.sourceGitDiff) {
    const { path, lines: total } = state.sourceGitDiff;
    const hidden = total - (state.sourceGitChanges?.length ?? 0);
    summaries.push(
      "",
      `${hidden > 0 ? `... ${hidden} more lines. ` : ""}Full diff (${total} lines) is in the run evidence: ${path}`,
    );
  }
  if (state.sourceGitInformational?.length)
    summaries.push(
      "",
      "Remote-tracking refs changed in the source repository (informational, e.g. a fetch):",
      "",
      ...state.sourceGitInformational.map((change) => `- ${change}`),
    );
  if (state.sandboxHooks?.outcome === "unavailable")
    summaries.push("", describeSandboxHooks(state.sandboxHooks));
  if (state.sandcastleIgnore?.outcome === "present-incomplete")
    summaries.push("", describeSandcastleIgnore(state.sandcastleIgnore));
  if (state.findings?.length)
    summaries.push(
      "",
      "Findings:",
      ...state.findings.map((finding) => inertItem(finding)),
    );

  const facts: string[] = [];
  appendVerifiedFacts(facts, state);

  const phases: string[] = [];
  for (const entry of state.history ?? []) {
    phases.push(
      `- ${entry.phase}: ${entry.status}${entry.error ? ` (${neutralizeMentions(entry.error)})` : ""}`,
    );
    // A prose review's first turn is the designed flow (ADR 0019), not a fault: its findings come in a later turn. The
    // saved continuation stays in the record.
    if (entry.continuation && entry.continuation.kind !== "prose")
      phases.push(
        `  - The model was resumed once after ${continuationCause(entry.continuation.kind)} (${neutralizeMentions(entry.continuation.reason)}).`,
      );
    if (entry.correctionTurn)
      phases.push(
        `  - The model was resumed once more to correct ${correctionCause(entry.correctionTurn.kind)} (${neutralizeMentions(entry.correctionTurn.reason)}).`,
      );
    for (const normalization of entry.result?.prTextNormalizations ?? [])
      phases.push(
        `  - The coordinator normalized the pull request text: ${neutralizeMentions(normalization)}.`,
      );
  }
  if (!state.history?.length) phases.push("- none");

  return composeReport(marker, state, env, {
    sections: [
      ["What happened", [...explanation]],
      ["Summaries", summaries],
      ["Verified facts", facts],
      ["Phases recorded", phases],
    ],
    closing: [
      ...modelCommandsSection(
        (state.history ?? []).flatMap((entry) => entry.modelCommands ?? []),
      ),
      ...modelSelectionSection({
        selection: state.executionConfig?.modelSelection,
        source: state.executionConfig?.modelSelectionSource,
        observations: (state.history ?? []).flatMap(
          (entry) => entry.modelObservations ?? [],
        ),
      }),
    ],
  });
}

// The fixed human summary as the lead, then each section collapsed; the run comment puts the run record last.
function composeReport(
  marker: string,
  state: RunReportState,
  env: ReportEnv,
  {
    sections,
    attention = false,
    closing = [],
  }: {
    sections: [string, string[]][];
    attention?: boolean;
    closing?: RunCommentSection[];
  },
) {
  const record = composeRunRecord(state);
  const parts: RunCommentSection[] = [
    collapsed(
      "Run",
      [
        ...retryReportLines(state),
        `## Factory run ${state.taskId}: ${state.status}`,
        timesLine(record),
        tokensLine(record.cost),
      ].join("\n"),
    ),
  ];
  for (const [title, body] of sections)
    if (body.some((line) => line.trim()))
      parts.push(collapsed(title, body.join("\n")));
  parts.push(...closing);
  return `${renderRunComment({
    marker,
    lead: ["", ...humanSummaryLines(state, env, attention)].join("\n"),
    sections: parts,
    record,
  })}\n`;
}

// What the model's first turn lacked: no block at all, or a block whose content could not be used.
function continuationCause(kind: string) {
  return kind === "invalid"
    ? "its <factory-result> block could not be used"
    : "its turn had no <factory-result> block";
}

// What the correction turn was for: pull request text that broke a rule, a result still invalid after the Continuation,
// a worktree left dirty (`uncommitted`), or a usable result the phase's caller sent back (`extra`).
const CORRECTION_CAUSES: Partial<Record<string, string>> = {
  "pr-text": "its pull request text",
  "invalid-result": "its <factory-result> block, which was still unusable",
  uncommitted: "the changes it left uncommitted",
  extra: "its result",
};

function correctionCause(kind: string) {
  return CORRECTION_CAUSES[kind] ?? CORRECTION_CAUSES["invalid-result"];
}
