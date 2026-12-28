// The runners `update-branch` opens go through the real Sandcastle runner's option validation (`runner-settings.ts`),
// which every other command's tasks already satisfy: a fake runner hid that these two tasks carried no `request`.
// Nothing here runs a phase or opens a sandbox; the stub returned in place of the real runner stops the run.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import { closeExecution } from "./execution-cleanup.ts";
import { makePhaseRunner } from "./cli.ts";
import { parseOptions } from "./cli-options.ts";
import { conflictPhase, openChecksRunner } from "./update-branch-command.ts";

const STOPPED = "stopped before any sandbox opened";

// `makePhaseRunner` builds the real runner, so its constructor validates the task and options; the stub is what the
// caller gets back, and it never starts a phase.
const createPhaseRunner = (async (
  ...factory: Parameters<typeof makePhaseRunner>
) => {
  await makePhaseRunner(...factory);
  return {
    run: async () => {
      throw new Error(STOPPED);
    },
    close: async () => undefined,
  };
}) as never;

// The base tip names the checks, as it does in a real run.
const repository = createScratchRepo(
  mkdtempSync(join(tmpdir(), "ub-request-")),
);
writeFileSync(
  join(repository, ".factory.json"),
  JSON.stringify({ checks: ["node check.mjs"] }),
);
git(repository, "add", ".");
git(repository, "commit", "-qm", "base");
const baseTip = git(repository, "rev-parse", "HEAD");

const options = parseOptions([
  "--repo",
  repository,
  "--runner",
  "sandcastle",
  "--claude-token-file",
  "/token",
]);

test("the conflict phase's runner passes the real runner's validation", async () => {
  const { resolveConflict } = conflictPhase({
    options,
    pullRequest: 7,
    repositoryPath: repository,
    stateDirectory: "/state",
    createPhaseRunner,
  });
  await assert.rejects(
    resolveConflict!({
      runId: "update-branch-7-ab",
      snapshot: "1".repeat(40),
      baseTip,
      close: closeExecution,
    } as never),
    new RegExp(STOPPED),
  );
});

test("the checks runner passes the real runner's validation", async () => {
  const runner = (await openChecksRunner({
    options,
    pullRequest: 7,
    repositoryPath: repository,
    stateDirectory: "/state",
    createPhaseRunner,
    commands: { checks: ["node check.mjs"], setup: [] },
    commit: "1".repeat(40),
    baseTip,
    runId: "update-branch-7-ab",
  })) as { run(): Promise<unknown> };
  await assert.rejects(runner.run(), new RegExp(STOPPED));
});
