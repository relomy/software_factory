// Checks at one head and the shared correction budget: attribution against the starting commit, the correction
// cycle, the hook gate, and the final checks after review. One factory per run, called by `runTask` where these
// closures were defined, after the saved run is loaded.
import { persist } from "./run-persistence.ts";
import {
  checksFailed,
  finish,
  humanStop,
  reportTargets,
  type RunEnd,
} from "./run-outcome.ts";
import type { PhaseCall } from "./phase-execution-types.ts";
import type { CheckedPhaseRunner } from "./runner-result-validation.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import { stoppedForHuman, type BaselineChecksResult } from "./phase-result.ts";
import { requireHead } from "./task-validation.ts";
import { notifyFinalChecksFailed } from "./publication.ts";
import {
  correctionRequest,
  runChecksAndAttribute,
} from "./check-attribution.ts";
import type { checkCommitHooks } from "./hook-gate.ts";
import { errorMessageText } from "./error-output.ts";

export const MAX_CORRECTION_CYCLES = 2;

// What the correction group reads of a runner result (`RunnerResult`, checked where the runner returns it).
type CheckResult = BaselineChecksResult;
interface AttributedFailure {
  check: string;
  attribution: string;
  reason?: string;
  evidence?: unknown;
}

interface HookRange {
  base: string;
  head: string;
  repositoryPath?: string;
}

type NoticeArgs = Parameters<typeof notifyFinalChecksFailed>[0];

interface CheckCorrectionScope {
  phaseRunner: CheckedPhaseRunner;
  task: { id: string; input: { head?: string } };
  state: SavedRun;
  statePath: string;
  signal?: AbortSignal;
  hookGate?: (range: HookRange) => ReturnType<typeof checkCommitHooks>;
  publication: unknown;
  phase: PhaseCall;
  phaseObservation: (phase: string, attempt: number | undefined) => unknown;
  recordSourceGitNotes: (lines: string[]) => Promise<void>;
}

export function makeCheckCorrection({
  phaseRunner,
  task,
  state,
  statePath,
  signal,
  hookGate,
  publication,
  phase,
  phaseObservation,
  recordSourceGitNotes,
}: CheckCorrectionScope) {
  // Checks at one head, with each failure attributed (introduced / pre-existing / unknown) by re-running the
  // checks once on the starting commit (see check-attribution.ts). The baseline run is the same checks
  // phase on another commit; it is not a run phase, so it adds no history or check attempt. Its result does
  // not depend on the head, so it is kept for the rest of the run.
  let baselineChecks: Promise<CheckResult> | undefined;
  const baselineAt = (commit: string) => {
    baselineChecks ??= (async () => {
      try {
        const result = await phaseRunner.run("checks", {
          task,
          baseline: true,
          observation: phaseObservation(
            "checks",
            state.history.findLast(
              (entry: { phase: string }) => entry.phase === "checks",
            )?.attempt,
          ),
          head: commit,
          currentHead: commit,
          startingCommit: state.startingCommit,
          checkAttempt: state.checkAttempts.length,
          signal,
          recordSourceGitNotes,
        });
        state.baselineChecks = {
          commit,
          result: result.result,
          findings: result.findings ?? [],
        };
        return result;
      } catch (error) {
        state.baselineChecks = {
          commit,
          error: errorMessageText(error),
        };
        throw error;
      } finally {
        await persist(statePath, state);
      }
    })();
    return baselineChecks;
  };
  const attributedChecks = async (head: string) => {
    const checks = await runChecksAndAttribute(
      { head, baseCommit: state.startingCommit ?? task.input.head },
      {
        runner: {
          head: (commit: string) => phase("checks", { head: commit }),
          baseline: baselineAt,
        },
      },
    );
    if (checks.failures.length > 0) {
      const attempt = state.checkAttempts.at(-1);
      if (!attempt)
        throw new Error(
          `Checks failed at ${head} but the saved run records no check attempt; inspect the saved run`,
        );
      // `reason` and `evidence` are present only for `unknown`: why no baseline could vouch for the failure.
      attempt.attribution = checks.failures.map(
        ({ check, attribution, reason, evidence }: AttributedFailure) => ({
          check,
          attribution,
          ...(reason ? { reason, evidence } : {}),
        }),
      );
      await persist(statePath, state);
    }
    return checks;
  };

  // One correction cycle on the current head. Returns the finished state when the run ends (a question or a
  // blocker); otherwise the head and the shared cycle budget advance and it returns undefined.
  const correct = async (findings: string[]) => {
    const correction = await phase("correction", {
      head: state.currentHead,
      findings,
    });
    if (stoppedForHuman(correction)) {
      return await finish(statePath, state, "needs-human", {
        ...humanStop(correction),
        findings,
      });
    }
    const correctedHead = requireHead(correction.head, "correction head");
    if (correctedHead === state.currentHead)
      throw new Error("Correction must produce a new head");
    state.currentHead = correctedHead;
    state.correctionCycles += 1;
    await persist(statePath, state);
  };

  // The correction decision for a head whose checks just ran: attributed check failures, then the hook gate
  // (run only when the checks leave nothing to correct). Returns undefined when nothing needs correcting
  // (the head may proceed), `{ ended }` when the run ends here, or `{}` after a correction (re-check).
  const correctIfNeeded = async (
    checks: Awaited<ReturnType<typeof attributedChecks>> | undefined,
    { failedStage }: { failedStage?: string } = {},
  ) => {
    let request = correctionRequest({ checks });
    // The checks-failed end, with the reason kind its facts give. The budget was spent only when a correction was still
    // needed and every cycle had run, not when an abort ended the run first or nothing introduced was left to correct.
    const checksFailedEnd = ({
      budgetSpent,
    }: {
      budgetSpent: boolean;
    }): RunEnd => [
      "checks-failed",
      checksFailed(
        state,
        {
          findings: checks?.findings ?? [],
          ...(failedStage ? { failedStage } : {}),
        },
        { budgetSpent },
      ),
    ];
    let exhausted = () =>
      checksFailedEnd({
        budgetSpent: state.correctionCycles >= MAX_CORRECTION_CYCLES,
      });
    // Nothing introduced is left but the checks still fail: main is already red (or the baseline is
    // unknown), so nothing is corrected or published.
    if (!request && (checks?.failures?.length as number) > 0)
      return {
        ended: await finish(
          statePath,
          state,
          ...checksFailedEnd({ budgetSpent: false }),
        ),
      };
    const rejected = request ? null : await rangeRejected(checks);
    if (rejected) {
      request = rejected;
      exhausted = (): RunEnd => [
        "needs-human",
        { reasonKind: "correction-exhausted" },
      ];
    }
    if (!request) return undefined;
    if (state.correctionCycles >= MAX_CORRECTION_CYCLES || signal?.aborted)
      return { ended: await finish(statePath, state, ...exhausted()) };
    return { ended: await correct(request.findings) };
  };

  // Verify startingCommit..currentHead against the target repo's hooks. Run once on every head whose checks
  // passed, before it is pushed, reviewed or handed off. A hook the model's commits skipped is a failure like
  // a failed check: it enters correction, and the run ends needs-human only when correction (within the
  // shared budget) cannot fix it. A head already verified clean is not re-run. Returns the correction request that
  // the checks and the detected bypass make, or null when the range is clean (or the gate is off or already ran).
  let verifiedHead: string | undefined;
  const rangeRejected = async (checks: unknown) => {
    if (!hookGate || verifiedHead === state.currentHead) return null;
    state.hookBypass = await hookGate({
      base: state.startingCommit,
      head: state.currentHead,
      ...(state.runRepository
        ? { repositoryPath: state.runRepository.repositoryPath }
        : {}),
    });
    await persist(statePath, state);
    if (!state.hookBypass.detected) verifiedHead = state.currentHead;
    return state.hookBypass.detected
      ? correctionRequest({
          checks: checks as Parameters<typeof correctionRequest>[0]["checks"],
          hookBypass: state.hookBypass as Parameters<
            typeof correctionRequest
          >[0]["hookBypass"],
        })
      : null;
  };

  // Checks on the head a reviewer left, with corrections within the shared budget, until the head passes.
  // Returns the finished state when the run ends here, otherwise undefined. `covered` skips the first check
  // run when a passing run already covers this exact head.
  const finalChecks = async ({ covered }: { covered: boolean }) => {
    while (true) {
      let checks;
      if (!covered) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
        checks = await attributedChecks(state.currentHead);
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
      const step = await correctIfNeeded(checks, {
        failedStage: "final-checks",
      });
      if (!step) return undefined;
      if (step.ended) {
        // Best effort: a failed notice is recorded and never changes the outcome.
        // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
        const notice = await notifyFinalChecksFailed({
          publication: publication as NoticeArgs["publication"],
          task,
          state,
          reportTarget: reportTargets.get(state),
        });
        if (notice.status === "failed") {
          state.events.push({
            type: "final-checks-notice-failed",
            error: notice.error,
            at: new Date().toISOString(),
          });
          // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
          await persist(statePath, state);
        }
        return step.ended;
      }
      covered = false;
    }
  };
  // Whether the checks, and the hook gate, pass on a commit the pull request review's fix turn made (ADR 0019). There is
  // no correction cycle: a commit that fails is discarded by the caller, and the run's own abort still ends the run.
  const fixChecks = async (head: string) => {
    const previous = state.currentHead;
    state.currentHead = head;
    try {
      const checks = await attributedChecks(head);
      signal?.throwIfAborted();
      if (checks.failures.length > 0) return false;
      return !(await rangeRejected(checks));
    } finally {
      state.currentHead = previous;
    }
  };
  return {
    attributedChecks,
    correctIfNeeded,
    rangeRejected,
    finalChecks,
    fixChecks,
  };
}
