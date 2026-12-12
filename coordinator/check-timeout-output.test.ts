// A check that hits the per-check limit ends the run `failed`; both outputs name the check, its command and the limit.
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
import { describeCheckTimeout } from "./check-timeout.ts";
import type { CheckTimeoutDiagnostic } from "./check-timeout.ts";

const reason = "Deterministic check exceeded its 5-minute limit";
const HEAD = "1".repeat(40);

function timeoutDiagnostic(
  overrides: Partial<CheckTimeoutDiagnostic> = {}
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

// Runs a task whose checks phase throws the way the runner does for a timed-out check, and returns the saved run.
async function runTimedOut(diagnostic: unknown) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-timeout-"));
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase) {
            if (phase === "implementation") return implemented(HEAD);
            throw Object.assign(new Error(reason), {
              diagnostics: ["check-attempt-001-check-02.error.json"],
              checkDiagnostic: diagnostic,
            });
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /5-minute limit/
    );
    return {
      state: JSON.parse(
        await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
      ) as RunReportState & EndedRecord,
      stateDirectory,
    };
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

test("a timed-out check reaches the ended run's report and terminal JSON through the engine", async () => {
  const { state, stateDirectory } = await runTimedOut(timeoutDiagnostic());
  assert.equal(state.status, "failed");
  const expected =
    "check-02 (`npm test`) hit the 5-minute limit; check-03 and check-04 were skipped and the run ended failed.";
  assert.ok(buildRunReport(state).includes(expected));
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
    "check-02 (`npm test`) hit the 30-second limit; the run ended failed."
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
  assert.doesNotMatch(buildRunReport(state), /hit the .* limit/);
});
