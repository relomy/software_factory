// A check that hits the per-check limit ends the run `failed`; both outputs name the check, its command and the limit.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { describeEndedRun } from "./cli-output.ts";
import { runTask } from "./engine.ts";
import { coordinatorIdentity, implemented, task } from "./engine-fixtures.ts";
import type { RunReportState } from "./report.ts";
import type { EndedRecord } from "./cli-output.ts";
import { buildRunReport } from "./report.ts";
import { readRunOutcome, stopCategoryOf } from "./run-outcome-read.ts";
import { withStopCode } from "./stop-code.ts";
import { describeCheckTimeout, isCheckTimeout } from "./check-timeout.ts";
import type { CheckTimeoutDiagnostic } from "./check-timeout.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  fakeSandbox,
  fakeWorktrees,
  runnerOptions,
  runnerRoot,
  type Answer,
} from "./sandcastle-runner-fakes.ts";

const reason = "Deterministic check exceeded its 5-minute limit";
const HEAD = "1".repeat(40);

function timeoutDiagnostic(
  overrides: Partial<CheckTimeoutDiagnostic> = {},
): CheckTimeoutDiagnostic {
  return {
    result: "error",
    head: HEAD,
    attempt: 1,
    check: "check-02",
    reason,
    timedOut: true,
    limitMs: 5 * 60 * 1000,
    command: "npm test",
    skippedChecks: ["check-03", "check-04"],
    partialOutput: {
      stdout: "unavailable",
      stderr: "unavailable",
      stdoutTruncated: false,
    },
    ...overrides,
  };
}

// Runs a task implemented at `head` whose checks phase is `checks`, expects it to end with a timeout, and returns the
// saved run.
async function runToTimeout(
  head: string,
  checks: (context: PhaseContext) => Promise<unknown>,
  expectedError = /exceeded its .* limit/,
) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-timeout-"));
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase, context) {
            if (phase === "implementation") return implemented(head);
            // The engine types the context it builds as `object`; phase-execution.ts builds a PhaseContext.
            return checks(context as PhaseContext);
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      expectedError,
    );
    return {
      state: JSON.parse(
        await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
      ) as RunReportState & EndedRecord,
      stateDirectory,
    };
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

// Runs a task whose checks phase throws the way the runner does for a timed-out check, and returns the saved run.
function runTimedOut(diagnostic: unknown) {
  return runToTimeout(HEAD, async () => {
    const error = new Error(reason);
    throw Object.assign(
      isCheckTimeout(diagnostic) ? withStopCode(error, "timeout") : error,
      {
        diagnostics: ["check-attempt-001-check-02.error.json"],
        checkDiagnostic: diagnostic,
      },
    );
  });
}

test("a real check timeout in the runner reaches the ended run's report and terminal JSON", async () => {
  const root = await runnerRoot();
  // The second of three checks never finishes, so it hits the runner's 5 ms limit.
  const answer: Answer = (command) => {
    if (command.endsWith(" npm test")) return new Promise(() => {});
    if (command.endsWith(" npm run lint"))
      return { exitCode: 0, stdout: "", stderr: "" };
    return undefined;
  };
  const worktrees = fakeWorktrees(() =>
    fakeSandbox({ head: root.head, answer }),
  );
  const runner = new SandcastlePhaseRunner(
    runnerOptions(root, worktrees.createWorktreeImpl, {
      checks: ["npm run lint", "npm test", "npm run build"],
      commandTimeoutMs: 5,
    }),
  );
  try {
    const { state, stateDirectory } = await runToTimeout(root.head, (context) =>
      runner.run("checks", context),
    );
    assert.equal(state.status, "failed");
    assert.equal(stopCategoryOf(readRunOutcome(state)), "timeout");
    const expected =
      "check-02 (`npm test`) hit the 5 ms limit; check-03 was skipped and the run ended failed.";
    assert.ok(buildRunReport(state).includes(expected));
    assert.deepEqual(describeEndedRun({ state, stateDirectory }).checkTimeout, {
      check: "check-02",
      message: expected,
    });
  } finally {
    await runner.close().catch(() => {});
    await root.cleanup();
  }
});

test("a timed-out check reaches the ended run's report and terminal JSON through the engine", async () => {
  const { state, stateDirectory } = await runTimedOut(timeoutDiagnostic());
  assert.equal(state.status, "failed");
  assert.equal(stopCategoryOf(readRunOutcome(state)), "timeout");
  const expected =
    "check-02 (`npm test`) hit the 5-minute limit; check-03 and check-04 were skipped and the run ended failed.";
  const report = buildRunReport(state);
  assert.match(
    report,
    /^\*\*Outcome:\*\* ❌ Failed: check-02 \(npm test\) hit its 5-minute limit$/mu,
  );
  assert.ok(report.includes(expected));
  assert.doesNotMatch(report, /Timed out/u);
  assert.match(report, /Raise the check's limit/u);
  const summary = describeEndedRun({ state, stateDirectory });
  assert.equal(summary.status, "failed");
  assert.deepEqual(summary.checkTimeout, {
    check: "check-02",
    message: expected,
  });
});

test("the message names the limit it ran with and leaves out the skipped clause when no check followed", () => {
  const checkTimeout = describeCheckTimeout({
    checkAttempts: [
      {
        result: "error",
        diagnostic: timeoutDiagnostic({ limitMs: 30_000, skippedChecks: [] }),
      },
    ],
  });
  assert.equal(
    checkTimeout?.message,
    "check-02 (`npm test`) hit the 30-second limit; the run ended failed.",
  );
});

test("an errored check that did not time out reports no timeout", async () => {
  const { check, reason: why } = timeoutDiagnostic();
  const { state, stateDirectory } = await runTimedOut({
    result: "error",
    check,
    reason: why,
  });
  assert.equal(describeEndedRun({ state, stateDirectory }).checkTimeout, null);
  const report = buildRunReport(state);
  assert.match(report, /^\*\*Outcome:\*\* ❌ Failed: a technical failure$/mu);
  assert.doesNotMatch(report, /hit the .* limit/);
});

test("a timed-out check is named only when the run failed in the checks, not in a later step", () => {
  const checkAttempts = [
    { result: "error", diagnostic: timeoutDiagnostic({ skippedChecks: [] }) },
  ];
  assert.equal(
    describeCheckTimeout({
      status: "failed",
      failedPhase: "checks",
      checkAttempts,
    })?.check,
    "check-02",
  );
  assert.equal(
    describeCheckTimeout({ status: "failed", checkAttempts })?.check,
    "check-02",
    "a record that saved no failed phase",
  );
  for (const failedPhase of ["publication", "review"])
    assert.equal(
      describeCheckTimeout({ status: "failed", failedPhase, checkAttempts }),
      null,
      `a run that failed in ${failedPhase}`,
    );
});

test("a run stopped by its own deadline reports Timed out even after a check timed out earlier", async () => {
  const { state } = await runToTimeout(
    HEAD,
    async () => {
      throw withStopCode(new Error("Run deadline passed"), "timeout");
    },
    /deadline passed/u,
  );
  state.checkAttempts = [
    {
      ...state.checkAttempts![0]!,
      result: "error",
      diagnostic: timeoutDiagnostic(),
    },
  ];
  state.failedPhase = "publication";
  assert.equal(stopCategoryOf(readRunOutcome(state)), "timeout");
  assert.match(buildRunReport(state), /⏱ Timed out/u);
});
