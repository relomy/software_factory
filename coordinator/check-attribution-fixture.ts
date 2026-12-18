// The check-attribution tests' fake runner and checks results, shared by check-attribution.test.ts and
// check-attribution-unknown.test.ts.
import assert from "node:assert/strict";
import { runChecksAndAttribute as attribute } from "./check-attribution.ts";

interface AttributedFailure {
  check: string;
  finding: string;
  attribution: string;
  reason?: unknown;
  evidence?: unknown;
}

type AttributionRunner = Parameters<typeof attribute>[1]["runner"];

interface AttributedChecks {
  result?: unknown;
  questions?: unknown;
  failures: AttributedFailure[];
}

const isFailure = (value: unknown): value is AttributedFailure =>
  typeof value === "object" &&
  value !== null &&
  "check" in value &&
  typeof value.check === "string" &&
  "finding" in value &&
  typeof value.finding === "string" &&
  "attribution" in value &&
  typeof value.attribution === "string";

const isAttributedChecks = (value: unknown): value is AttributedChecks =>
  typeof value === "object" &&
  value !== null &&
  "failures" in value &&
  Array.isArray(value.failures) &&
  value.failures.every(isFailure);

// `runChecksAndAttribute` is untyped JavaScript, and its result spreads the runner's untyped result. This view
// checks the shape the tests read and returns the same object, typed, so a test still sees every key it has.
export async function runChecksAndAttribute(
  scope: { head: string; baseCommit: string },
  { runner }: { runner: AttributionRunner },
) {
  const checks: unknown = await attribute(scope, { runner });
  assert.ok(isAttributedChecks(checks), "an attributed checks result");
  return checks;
}

export const base = "a".repeat(40);
export const head = "b".repeat(40);

// What the fake runner resolves to (or throws) for one commit.
export type Outcome =
  | Error
  | (Awaited<ReturnType<AttributionRunner["head"]>> & Record<string, unknown>);

interface RunnerCall {
  kind: string;
  commit: string;
}

// A fake runner adapter: outcomes keyed by commit, recording every call (the seam the engine crosses).
export function fakeRunner(outcomes: Record<string, Outcome>) {
  const calls: RunnerCall[] = [];
  const run = (kind: string) => async (commit: string) => {
    calls.push({ kind, commit });
    const outcome = outcomes[commit];
    if (outcome instanceof Error) throw outcome;
    return outcome as Exclude<Outcome, Error>;
  };
  return { runner: { head: run("head"), baseline: run("baseline") }, calls };
}

export const failed = (...findings: string[]) => ({
  result: "failed",
  findings,
});

export const setupFinding = (code: number, command = "npm ci") =>
  `setup exited with code ${code}: ${command}\nboom`;

// A failed checks result for a setup that did not succeed: the finding text is the runner's business; what
// attribution reads is the structured `setupFailure` beside it.
export const setupFailed = (setupFailure: Record<string, unknown>) => ({
  result: "failed",
  findings: ["setup failed (text not parsed)"],
  setupFailure: { timedOut: false, output: "", ...setupFailure },
});

export const unknownFailure = (checks: AttributedChecks) => {
  assert.equal(checks.failures.length, 1);
  const failure = checks.failures[0];
  assert.ok(failure);
  const { attribution, reason, evidence } = failure;
  assert.equal(attribution, "unknown");
  return { reason, evidence };
};
