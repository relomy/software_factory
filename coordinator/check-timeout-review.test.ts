// A pull request review whose checks hit the per-check limit ends the run `failed` as `timeout`, with the report text of
// the check, as an Implement run does (check-timeout-output.test.ts).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { directPushPublisher } from "./direct-push-fixture.ts";
import { runTask } from "./engine.ts";
import {
  coordinatorIdentity,
  environment,
  fakeTracker,
  pullRequest,
  task,
} from "./pr-review-fixture.ts";
import { buildRunReport } from "./report.ts";
import { readRunOutcome, stopCategoryOf } from "./run-outcome-read.ts";
import type { RunReportState } from "./report.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  fakeSandbox,
  fakeWorktrees,
  runnerOptions,
  runnerRoot,
} from "./sandcastle-runner-fakes.ts";
import type { SavedRun } from "./saved-run-resume.ts";

test("a pull request review that ends on a check timeout records timeout and reports the check", async () => {
  let saved: SavedRun | undefined;
  const root = await runnerRoot();
  const sandcastle = new SandcastlePhaseRunner(
    runnerOptions(
      root,
      fakeWorktrees(() => fakeSandbox({ head: root.head })).createWorktreeImpl,
      { checks: ["npm test"], commandTimeoutMs: 5 },
    ),
  );
  await environment(async (env) => {
    const runner = {
      async run(phase: string) {
        assert.equal(phase, "checks");
        // The error the runner throws for a check that outlives its limit.
        const timeout = await sandcastle
          .execWithDeadline("npm test", 5, undefined, {
            exec: () => new Promise(() => undefined),
          })
          .catch((error: unknown) => error);
        throw Object.assign(timeout as Error, {
          checkDiagnostic: {
            result: "error",
            attempt: 1,
            check: "check-01",
            reason: (timeout as Error).message,
            timedOut: true,
            limitMs: 5 * 60 * 1000,
            command: "npm test",
            skippedChecks: [],
            partialOutput: {
              stdout: "unavailable",
              stderr: "unavailable",
              stdoutTruncated: false,
            },
          },
        });
      },
    };
    await assert.rejects(
      runTask(task, runner, env.stateDirectory, {
        coordinatorIdentity,
        reviewPullRequest: pullRequest(env.prHead, env.comparisonFor()),
        publication: {
          git: directPushPublisher({
            secrets: () => [],
            repositoryPath: env.work,
          }),
          tracker: fakeTracker([], []),
        },
      }),
      /exceeded its .* limit/,
    );
    saved = JSON.parse(
      await readFile(join(env.stateDirectory, `${task.id}.json`), "utf8"),
    ) as SavedRun;
  });
  assert.equal(saved!.status, "failed");
  assert.equal(stopCategoryOf(readRunOutcome(saved!)), "timeout");
  const report = buildRunReport(saved as RunReportState);
  assert.match(
    report,
    /^\*\*Outcome:\*\* ❌ Failed: check-01 \(npm test\) hit its 5-minute limit$/mu,
  );
  assert.match(report, /Raise the check's limit/u);
  assert.doesNotMatch(report, /Timed out/u);
});
