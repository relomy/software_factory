// The turns after a review's list of findings (ADR 0019, 0021): a pull request review settles its suspicions first, then
// both reviews fix what is confirmed, and a browser review whose fix changed a UI path retakes its screenshots and fixes
// once more what is still visible (#1310). Returns the one `reviewed` result built from the findings and what became of
// them. Private to `coordinator/sandcastle-runner/agent-turns.ts`.
import {
  confirmedOf,
  listedFindings,
  prReviewResult,
  suspicionsOf,
} from "../pr-review-result.ts";
import type { PhaseContext } from "../run-task-types.ts";
import { fixArguments } from "./implement-review-turns.ts";
import {
  discardLeftBehind,
  runFixTurn,
  runSettleTurn,
  type CaptureRead,
  type FixPrompt,
  type ReviewTurnName,
  type WorktreeRunner,
} from "./pr-review-turns.ts";
import { recheckFix } from "../visual-recheck-turns.ts";

function fixPromptOf(
  context: Pick<PhaseContext, "prReview" | "descriptionCorrectable">,
  followUp: Parameters<typeof fixArguments>[0],
): FixPrompt {
  if (context.prReview && !context.descriptionCorrectable)
    return { name: "pr-review-fix" };
  return {
    name: context.prReview
      ? "pr-review-fix-description"
      : "implement-review-fix",
    values: fixArguments(followUp),
  };
}

type ResumedTurn = { stdout: string; resume?: unknown };

export async function settleAndFix<Turn extends ResumedTurn>(
  runner: WorktreeRunner & { checks: readonly string[] },
  {
    list,
    prose,
    latest,
    followUp,
    beforeHead,
    signal,
    shape,
    context,
    resume,
    capture,
  }: {
    list: Record<string, unknown>;
    prose: string;
    // The session the list turn ended in; each later turn resumes the one before it.
    latest: Turn;
    // The prompt arguments the runner has. The implement run's review (not a pull request review) fixes with its own
    // prompt, and has no settle turn, because its check already tried to settle each point and its fix commits go
    // through the coordinator's final checks. A pull request review whose description is still the factory's own (ADR
    // 0019) fixes with the prompt that offers it.
    followUp: Parameters<typeof fixArguments>[0];
    beforeHead: string;
    signal: AbortSignal | undefined;
    shape: { architectureReview?: boolean };
    context: Pick<
      PhaseContext,
      | "checkFixes"
      | "recordFixChecks"
      | "deadlineAt"
      | "recordReviewDiscard"
      | "recordReviewList"
      | "visualRecheck"
      | "prReview"
      | "descriptionCorrectable"
    >;
    resume: (from: Turn, prompt: string, name: ReviewTurnName) => Promise<Turn>;
    // Saves the evidence of each of these turns once it returned.
    capture?: CaptureRead;
  },
) {
  let session = latest;
  const fixPrompt = fixPromptOf(context, followUp);
  const common = {
    beforeHead,
    signal,
    shape,
    recordDiscard: context.recordReviewDiscard,
    capture,
    send: async (prompt: string, name: ReviewTurnName = "settle") =>
      (session = await resume(session, prompt, name)),
  };
  const asked = listedFindings(list);
  const { screenshotEvidence } = list;
  const save = (found: readonly (typeof asked)[number][]) =>
    context.recordReviewList?.(
      prReviewResult({ prose, findings: found, screenshotEvidence }),
    );
  if (suspicionsOf(asked).length) await save(asked);
  const { findings } = context.prReview
    ? await runSettleTurn(runner, {
        ...common,
        from: latest,
        findings: asked,
        deadlineAt: context.deadlineAt,
      })
    : { findings: asked };
  const confirmed = confirmedOf(findings);
  if (confirmed.length === 0)
    return prReviewResult({ prose, findings, screenshotEvidence });
  await save(findings);
  const fixing = {
    ...common,
    checks: runner.checks,
    prompt: fixPrompt,
    // The implement run's fix commits go through the coordinator's final checks instead.
    ...(context.prReview ? { checking: context } : {}),
  };
  await context.visualRecheck?.beforeFix();
  let fix = await runFixTurn(runner, {
    ...fixing,
    from: session,
    findings,
    confirmed,
  });
  if (context.visualRecheck)
    fix = await recheckFix(runner, {
      fix,
      findings,
      confirmed,
      recheck: context.visualRecheck,
      deadlineAt: context.deadlineAt,
      signal,
      shape,
      recordDiscard: context.recordReviewDiscard,
      capture,
      retake: (prompt) => common.send(prompt, "retake"),
      discard: (from) => discardLeftBehind(runner, from),
      // The same checks as the first fix: the second runs from the head the first left.
      fixAgain: (again, from) =>
        runFixTurn(runner, {
          ...fixing,
          from: session,
          findings: again,
          confirmed: again,
          beforeHead: from,
        }),
    });
  return prReviewResult({ prose, findings, fix, screenshotEvidence });
}
