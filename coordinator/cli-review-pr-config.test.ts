import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  exists,
  factoryJson,
  recordingRunners,
  reviewPrEnvironment,
  runCli,
} from "./cli-config-fixtures.ts";
import { readJson, valueAt } from "../scripts/test-support/json-reader.ts";

test("--review-pr takes its commands from the base branch tip on origin, and checks the PR head", () =>
  reviewPrEnvironment(
    async ({
      args,
      createWriters,
      writes,
      stateDir,
      baseTip,
      branchPoint,
      prHead,
    }) => {
      const runners = recordingRunners({
        checks: () => ({ result: "failed", findings: ["red"] }),
      });
      await runCli(args, {
        createWriters,
        createPhaseRunner: runners.createPhaseRunner,
      });
      assert.deepEqual(runners.created, [{ checks: ["base-check"] }]);
      const checks = runners.phases.find(({ phase }) => phase === "checks")!;
      assert.equal(checks.context.currentHead, prHead);
      const saved = readJson(
        await readFile(join(stateDir, "review-7.json"), "utf8"),
      );
      assert.deepEqual(valueAt(saved, "executionConfig", "checkCommands"), [
        "base-check",
      ]);
      assert.equal(
        valueAt(saved, "executionConfig", "factoryConfigCommit"),
        baseTip,
      );
      assert.equal(valueAt(saved, "startingCommit"), prHead);
      // The review compares against the merge-base with the fetched base tip, wired through the CLI.
      assert.deepEqual(
        {
          targetBranch: valueAt(saved, "pullRequestReview", "targetBranch"),
          targetTip: valueAt(saved, "pullRequestReview", "targetTip"),
          mergeBase: valueAt(saved, "pullRequestReview", "mergeBase"),
          head: valueAt(saved, "pullRequestReview", "head"),
          diffEmpty: valueAt(saved, "pullRequestReview", "diffEmpty"),
        },
        {
          targetBranch: "main",
          targetTip: baseTip,
          mergeBase: branchPoint,
          head: prHead,
          diffEmpty: false,
        },
      );
      assert.equal(checks.context.reviewBase, branchPoint);
      assert.deepEqual(writes, []);
    },
    { baseConfig: factoryJson({ checks: ["base-check"] }) },
  ));

test("--review-pr with an invalid config at the base tip makes no GitHub write and no state", () =>
  reviewPrEnvironment(
    async ({ args, createWriters, writes, stateDir }) => {
      const runners = recordingRunners();
      await assert.rejects(
        runCli(args, {
          createWriters,
          createPhaseRunner: runners.createPhaseRunner,
        }),
        /\.factory\.json at .{7}: not valid JSON/,
      );
      assert.deepEqual(runners.created, []);
      assert.deepEqual(writes, []);
      assert.equal(await exists(stateDir), false);
    },
    { baseConfig: "{ nope" },
  ));

test("--review-pr whose pull request head is neither local nor fetchable from origin fails with a clear message before any state or runner", () => {
  const missingHead = "9".repeat(40);
  return reviewPrEnvironment(
    async ({ args, createWriters, writes, stateDir }) => {
      const runners = recordingRunners();
      await assert.rejects(
        runCli(args, {
          createWriters,
          createPhaseRunner: runners.createPhaseRunner,
        }),
        new RegExp(
          `Pull request head ${missingHead} is not available in .* and could not be fetched from origin`,
        ),
      );
      assert.deepEqual(runners.created, []);
      assert.deepEqual(writes, []);
      assert.equal(await exists(stateDir), false);
    },
    {
      baseConfig: factoryJson({ checks: ["base-check"] }),
      reportedPrHead: missingHead,
    },
  );
});
