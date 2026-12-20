// The correction turn: the one extra model turn, resumed in the same session, for a failure the coordinator cannot
// normalize away and that the shape Continuation did not fix. Two causes: the pull request text breaks a rule
// (`pr-text`), or the result is still `invalid` after the Continuation (`invalid-result`). When neither applies, the
// caller's `ExtraCorrection` may claim the turn (`extra`). It is separate from the Continuation, which keeps its own
// one turn, so a phase has at most two in-session correction turns. Private to `agent-turns.ts`.
import {
  invalidBlockPrompt,
  invalidReportPrompt,
  invalidResultPrompt,
} from "../agent-result-reading.ts";
import { PR_REVIEW_LIST } from "../pr-review-result.ts";
import { pullRequestTextProblem } from "../pull-request-text.ts";
import type { ExtraCorrection } from "../run-task-types.ts";
import type { Evidence, ResultRead } from "./turn-evidence.ts";
import { errorMessageText } from "../error-output.ts";
import type { WorktreeRunner } from "./pr-review-turns.ts";

// The one follow-up a phase gets when the model's turn had no result. Sandcastle resumes the model's own session with
// it, so the model keeps its context; a second Sandcastle iteration would start fresh. The provider still holds the
// resumed turn to the result schema, so the follow-up only asks for the result, not for a format.
export const CONTINUATION_PROMPT =
  "You ended without a result. Finish the task and give exactly one result as your final output, in its `report` member.";

// Set once the phase spent its correction turn.
export interface Correction {
  kind: "pr-text" | "invalid-result" | "extra";
  reason: string;
  priorRead: ResultRead;
  priorEvidence: Evidence | undefined;
  resumed: boolean;
}

// Why a turn's read needs the correction turn, and what the model is told.
export interface CorrectionProblem {
  kind: Correction["kind"];
  reason: string;
  prompt: string;
  // Only an `extra` problem has one: its reply may be unusable without costing the phase its result.
  onUnusableReply?: () => void;
}

// The text the model sees for pull request text it must fix. `reason` is coordinator-owned wording that names fields
// and rules, never model text.
function pullRequestTextPrompt(phase: string, reason: string) {
  // A review does not own the title: its result has no `prTitle`.
  const fields =
    phase === "review"
      ? "prSummary, prEvidence and prMergeDanger as plain strings (no headings or issue-closing directives; the coordinator writes the template headings)"
      : "prTitle, prSummary, prEvidence and prMergeDanger as plain strings (prTitle on one line, no headings or issue-closing directives in the others; the coordinator writes the template headings)";
  return `The pull request text in your result could not be used: ${reason}. Give exactly one corrected result as your final output, in its \`report\` member, that keeps the same result, with ${fields}. Do not repeat the task or make new changes.`;
}

// What, if anything, is wrong with `read` beyond what the Continuation handles. A `missing` result is not corrected: it
// stays a plain failure.
export function correctionProblem(
  phase: string,
  read: ResultRead,
  {
    required,
    committed,
    enforced = false,
  }: { required: boolean; committed: boolean; enforced?: boolean },
): CorrectionProblem | undefined {
  // A pull request review's list is asked for after the prose, so a reply without its result is corrected as well. With
  // `enforced` the list was launched with its result schema (ADR 0019); the implement run's list is still a block.
  if (phase === PR_REVIEW_LIST && read.kind !== "valid")
    return {
      kind: "invalid-result",
      reason: read.error,
      prompt: (enforced ? invalidReportPrompt : invalidBlockPrompt)(
        read,
        "list of findings",
      ),
    };
  if (read.kind === "invalid")
    return {
      kind: "invalid-result",
      reason: read.error,
      prompt: invalidResultPrompt(read),
    };
  if (read.kind !== "valid") return undefined;
  const reason = pullRequestTextProblem(
    phase,
    read.output as Record<string, unknown>,
    { required, committed },
  );
  return reason === undefined
    ? undefined
    : { kind: "pr-text", reason, prompt: pullRequestTextPrompt(phase, reason) };
}

// The caller's claim on the turn, asked only when `correctionProblem` found nothing. The prompt is opaque here, so the
// recorded reason is the coordinator's own.
export async function extraCorrectionProblem(
  read: ResultRead,
  extraCorrection: ExtraCorrection | undefined,
): Promise<CorrectionProblem | undefined> {
  if (read.kind !== "valid") return undefined;
  const extra = await extraCorrection?.(read.output);
  return (
    extra && {
      kind: "extra",
      reason: "the phase asked for a follow-up",
      prompt: extra.prompt,
      onUnusableReply: extra.onUnusableReply,
    }
  );
}

// A correction resume that threw: the read that called for it stays as the cause.
export function correctionFailure(
  error: unknown,
  problem: CorrectionProblem,
  priorEvidence?: Evidence,
) {
  const reason = errorMessageText(error);
  return new Error(
    `Resuming the model for a correction turn failed: ${reason} (previous turn raw output: ${priorEvidence?.absolutePath}; it needed correction: ${problem.reason})`,
  );
}

// Whether the model's process has ended, from Sandcastle's `AgentError` (its `AgentIdleTimeoutError` and anything else
// leave that open: a timed-out process may still be writing to the branch).
export const modelExited = (error: unknown) =>
  error instanceof Error && error.name === "AgentError";

// Whether the branch head and working tree read the same as `before`; false when either could not be read.
export async function branchUnchanged(
  runner: Pick<WorktreeRunner, "readHead" | "readWorkingTreeStatus">,
  before: [string, string] | undefined,
): Promise<boolean> {
  if (!before) return false;
  try {
    const [head, status] = await Promise.all([
      runner.readHead(),
      runner.readWorkingTreeStatus(),
    ]);
    return head === before[0] && status === before[1];
  } catch {
    return false;
  }
}
