// The turns after a review's list of findings (ADR 0019, 0021): a pull request review settles its suspicions first, then
// both reviews fix what is confirmed. Returns the one `reviewed` result built from the findings and what became of
// them. Private to `coordinator/sandcastle-runner/agent-turns.ts`.
import {
  confirmedOf,
  listedFindings,
  prReviewResult,
  suspicionsOf,
} from "../pr-review-result.ts";
import type { PhaseContext } from "../run-task-types.ts";
import {
  runFixTurn,
  runSettleTurn,
  type CaptureRead,
  type ReviewTurnName,
  type WorktreeRunner,
} from "./pr-review-turns.ts";

type ResumedTurn = { stdout: string; resume?: unknown };

export async function settleAndFix<Turn extends ResumedTurn>(
  runner: WorktreeRunner & { checks: readonly string[] },
  {
    list,
    prose,
    latest,
    implement,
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
    // Set for the implement run's review: its fix prompt's arguments. It has no settle turn, because its check already
    // tried to settle each point, and its fix commits go through the coordinator's final checks.
    implement?: Record<string, string | null | undefined>;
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
    >;
    resume: (from: Turn, prompt: string, name: ReviewTurnName) => Promise<Turn>;
    // Saves the evidence of the settle and fix turns' reads.
    capture?: CaptureRead;
  },
) {
  let session = latest;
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
  const { findings } = implement
    ? { findings: asked }
    : await runSettleTurn(runner, {
        ...common,
        from: latest,
        findings: asked,
        deadlineAt: context.deadlineAt,
      });
  const confirmed = confirmedOf(findings);
  if (confirmed.length === 0)
    return prReviewResult({ prose, findings, screenshotEvidence });
  await save(findings);
  const fix = await runFixTurn(runner, {
    ...common,
    from: session,
    findings,
    confirmed,
    checks: runner.checks,
    ...(implement ? { implement } : { checking: context }),
  });
  return prReviewResult({ prose, findings, fix, screenshotEvidence });
}
