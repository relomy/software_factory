// A phase runner's result, checked where the runner returns it. The runner is outside the engine (a Sandcastle model
// turn, a fixture, a test double), so what it returns is `unknown` until `parseRunnerResult` has run: `RunnerResult` is
// derived from that parser and from nothing else, so the engine reads `result` and `findings` as typed values and every
// other field stays `unknown`. The parser returns a copy that keeps the runner's other fields as they were; the phase's
// own rules (`normalizeResult`) still apply to them afterwards.
import { fields, list, open, ShapeError, text } from "./shape-parsers.ts";

// A review's `findings` are structured objects, checked by the review's own rules (`review-findings.ts`), not a list of
// strings like a checks result's.
function runnerResultRecord(value: unknown, at: string, phase: string) {
  const record = fields(value, at);
  return open(record, {
    result: text(record.result, `${at}.result`),
    ...(record.findings === undefined || phase === "review"
      ? {}
      : { findings: list(record.findings, `${at}.findings`, text) }),
  });
}

/** What a phase runner returned, as `parseRunnerResult` checks it. */
export type RunnerResult = ReturnType<typeof runnerResultRecord>;

/** Checks what the runner returned for `phase` and returns it typed, refusing a result that does not match. */
export function parseRunnerResult(value: unknown, phase: string): RunnerResult {
  try {
    return runnerResultRecord(value, "result", phase);
  } catch (error) {
    if (!(error instanceof ShapeError)) throw error;
    throw new Error(
      `The ${phase} phase runner returned a result that is not valid: ${error.message}`,
      { cause: error },
    );
  }
}

/** A phase runner as the engine's closures call it: the same runner, with its results checked where it returns them. */
export interface CheckedPhaseRunner {
  readonly reportsReadiness?: boolean;
  run(name: string, context: object): Promise<RunnerResult>;
}

/** The runner the engine's closures call. The runner itself is untouched, so cleanup still gets the original. */
export function checkRunnerResults(runner: {
  reportsReadiness?: boolean;
  run(name: string, context: object): Promise<unknown>;
}): CheckedPhaseRunner {
  return {
    get reportsReadiness() {
      return runner.reportsReadiness;
    },
    run: async (name, context) =>
      parseRunnerResult(await runner.run(name, context), name),
  };
}
