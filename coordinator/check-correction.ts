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
import { refuseWorkflowFiles } from "./workflow-files-need-human.ts";
import {
  correctionRequest,
  runChecksAndAttribute,
} from "./check-attribution.ts";
import type { checkCommitHooks } from "./hook-gate.ts";
import { errorMessageText } from "./error-output.ts";
import {
  stopSignalDetails,
  stopSignalOf,
  type StopSignal,
} from "./run-abort.ts";
import { lastCheckTimeout } from "./check-timeout.ts";
import type { FixChecksVerdict } from "./review-fix-checks.ts";

export const MAX_CORRECTION_CYCLES = 2;

// What the correction group reads of a runner result (`RunnerResult`, checked where the runner returns it).
type CheckResult = BaselineChecksResult;
interface AttributedFailure {
  check: string;
  finding: string;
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

// A correction that reports completion on the head it was given: allowed once per run, for the checks' findings,
// because the coordinator runs the checks again on that commit and the rerun decides. `unchangedCorrection` is set
// then and kept, so a later unchanged correction fails. A hook bypass is deterministic, so a correction that leaves it
// unchanged fails as it did before.
function acceptUnchangedCorrection(state: SavedRun, rerunOnNoChange: boolean) {
  if (!rerunOnNoChange || state.unchangedCorrection)
    throw new Error("Correction must produce a new head");
  state.unchangedCorrection = { head: state.currentHead };
}

// Whether the checks that just ran leave the run ending `checks-failed` without a correction: nothing introduced is
// left to correct, or they are the rerun after a correction that changed nothing, and failed again.
function endsChecksFailed(
  state: SavedRun,
  request: ReturnType<typeof correctionRequest>,
  checks: { failures?: unknown[] } | undefined,
) {
  if (!request) return (checks?.failures?.length ?? 0) > 0;
  return state.unchangedCorrection?.head === state.currentHead;
}

/** What can have stopped a run: its abort signal, and the signal the baseline run's own error carried. */
interface Stops {
  signal: AbortSignal | undefined;
  baseline?: StopSignal | undefined;
}

// A baseline run that threw: the run keeps the error, and `stops` the signal the error carries, if any.
function recordBaselineError({
  state,
  stops,
  commit,
  error,
}: {
  state: SavedRun;
  stops: Stops;
  commit: string;
  error: unknown;
}) {
  stops.baseline = stopSignalOf(error);
  state.baselineChecks = { commit, error: errorMessageText(error) };
}

// The details of a `checks-failed` end. A signal marks it as stopped only when it cut short what would have settled the
// failing checks: a correction still to be made, or the baseline run, whose own error then carries the signal.
function checksFailedEndDetails(
  state: SavedRun,
  stops: Stops,
  request: ReturnType<typeof correctionRequest>,
  checks: { findings?: string[] | undefined; failures?: unknown[] } | undefined,
  failedStage: string | undefined,
) {
  const correctionCut =
    request !== null &&
    state.correctionCycles < MAX_CORRECTION_CYCLES &&
    !endsChecksFailed(state, request, checks);
  const stopSignal = correctionCut
    ? stopSignalOf(stops.signal?.reason)
    : request
      ? undefined
      : stops.baseline;
  return {
    findings: checks?.findings ?? [],
    ...(failedStage ? { failedStage } : {}),
    ...(stopSignal ? { stopSignal } : {}),
  };
}

// The end of a head the hook gate rejected that gets no further correction. With a cycle left, a signal is why.
function rejectedRangeEnd(
  state: SavedRun,
  signal: AbortSignal | undefined,
): RunEnd {
  return [
    "needs-human",
    {
      reasonKind: "correction-exhausted",
      ...(state.correctionCycles < MAX_CORRECTION_CYCLES
        ? stopSignalDetails(signal?.reason)
        : {}),
    },
  ];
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
  const stops: Stops = { signal };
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
        recordBaselineError({ state, stops, commit, error });
        throw error;
      } finally {
        await persist(statePath, state);
      }
    })();
    return baselineChecks;
  };
  const attributedChecksWith = async (
    head: string,
    baseline: (commit: string) => Promise<CheckResult>,
  ) => {
    const checks = await runChecksAndAttribute(
      { head, baseCommit: state.startingCommit ?? task.input.head },
      {
        runner: {
          head: (commit: string) => phase("checks", { head: commit }),
          baseline,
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
  const attributedChecks = (head: string) =>
    attributedChecksWith(head, baselineAt);

  // One correction cycle on the current head. Returns the finished state when the run ends (a question or a
  // blocker); otherwise the head and the shared cycle budget advance and it returns undefined.
  const correct = async (findings: string[], rerunOnNoChange: boolean) => {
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
      acceptUnchangedCorrection(state, rerunOnNoChange);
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
        checksFailedEndDetails(state, stops, request, checks, failedStage),
        { budgetSpent },
      ),
    ];
    let exhausted = () =>
      checksFailedEnd({
        budgetSpent: state.correctionCycles >= MAX_CORRECTION_CYCLES,
      });
    // Nothing introduced is left but the checks still fail: main is already red (or the baseline is
    // unknown), so nothing is corrected or published. The rerun after a correction that changed nothing, when it
    // fails again, ends the same way: there is no second rerun.
    if (endsChecksFailed(state, request, checks))
      return {
        ended: await finish(
          statePath,
          state,
          ...(request ? exhausted() : checksFailedEnd({ budgetSpent: false })),
        ),
      };
    const rejected = request ? null : await rangeRejected(checks);
    if (rejected) {
      request = rejected;
      exhausted = () => rejectedRangeEnd(state, signal);
    }
    if (!request) return undefined;
    if (state.correctionCycles >= MAX_CORRECTION_CYCLES || signal?.aborted)
      return { ended: await finish(statePath, state, ...exhausted()) };
    return { ended: await correct(request.findings, !rejected) };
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
        // A reviewer or correction commit can add workflow files the App cannot publish: stop before the checks.
        // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
        await refuseWorkflowFiles({
          publication: publication as Parameters<
            typeof refuseWorkflowFiles
          >[0]["publication"],
          state,
        });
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
  // The command a check name stands for, from the commands the run was configured with; the name itself when the run
  // records none.
  const commandOf = (check: string) => {
    const commands = state.executionConfig?.checkCommands;
    const index = Number(/^check-(\d+)$/u.exec(check)?.[1]) - 1;
    const command = Array.isArray(commands)
      ? (commands[index] as unknown)
      : undefined;
    return typeof command === "string" ? command : undefined;
  };

  // The checks, and the hook gate, on a commit the pull request review's fix turn made (ADR 0019), run while that review
  // phase is open. A failure says why it failed: the runner repairs only one the commits introduced. It is attributed from
  // the saved passing checks at the starting commit and never by a baseline run (see `startingCommitPassed`). A check that times
  // out is a verdict, not a thrown error, so the finished review is still posted. The run's own abort ends the run.
  let fixHeadPassed: string | undefined;
  // What the starting commit says about a failure on the fix commits, with no run of the checks on it: a pull request
  // review starts only after the configured checks passed on the starting commit, and that attempt is saved, so every
  // check that fails on the fix head was broken by the fix commits. A run that saved no such attempt has no baseline to
  // vouch for it, and a baseline run here would create the branch `<task branch>-baseline`, which the review turn's
  // source git guard fails the phase for. The failure is then `unknown`.
  const startingCommitPassed = async (commit: string): Promise<CheckResult> => {
    const passed = state.checkAttempts.some(
      (attempt: { head?: string; result?: string }) =>
        attempt.head === commit && attempt.result === "passed",
    );
    if (!passed)
      throw new Error(
        `The saved run records no passing checks at the starting commit ${commit}; a review's fix commits are not checked against a baseline run`,
      );
    return { result: "passed", findings: [] };
  };
  const fixChecks = async (head: string): Promise<FixChecksVerdict> => {
    const previous = state.currentHead;
    state.currentHead = head;
    try {
      let checks;
      try {
        checks = await attributedChecksWith(head, startingCommitPassed);
      } catch (error) {
        const timeout = lastCheckTimeout(state);
        if (signal?.aborted || !timeout) throw error;
        return {
          passed: false,
          kind: "timeout",
          check: timeout.check,
          command: timeout.command,
          finding: "",
          output: "",
          limitMs: timeout.limitMs,
        };
      }
      signal?.throwIfAborted();
      const failures = checks.failures as AttributedFailure[];
      const [first] = failures;
      if (first)
        return {
          passed: false,
          kind: failures.every(
            ({ attribution }) => attribution === "introduced",
          )
            ? "introduced"
            : "not-introduced",
          check: first.check,
          command: commandOf(first.check),
          finding: first.finding,
          output: failures.map(({ finding }) => finding).join("\n\n"),
        };
      const hookBypassBefore = state.hookBypass;
      if (await rangeRejected(checks)) {
        // The commits are discarded, so the saved run keeps the bypass result of the head it ends on, not of theirs. No
        // later run of the gate corrects it when that head was verified before the review.
        if (hookBypassBefore === undefined) delete state.hookBypass;
        else state.hookBypass = hookBypassBefore;
        await persist(statePath, state);
        return { passed: false, kind: "hook-gate", finding: "", output: "" };
      }
      fixHeadPassed = head;
      return { passed: true };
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
    // The fix head the checks and the hook gate passed on, so the final checks do not run it again.
    fixHeadPassed: () => fixHeadPassed,
  };
}
