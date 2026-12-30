// The conflict phase `update-branch` is wired with: which model it runs and what the runner it opens is given.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import { parseOptions } from "./cli-options.ts";
import { allowedModelSelection, DEFAULT_MODELS } from "./model-allowlist.ts";
import { conflictPhase } from "./update-branch-command.ts";

// A repository whose base tip names the checks the phase's runner is given, and that tip.
function repositoryWithChecks() {
  const path = createScratchRepo(mkdtempSync(join(tmpdir(), "ub-command-")));
  writeFileSync(
    join(path, ".factory.json"),
    JSON.stringify({ checks: ["node check.mjs"] }),
  );
  git(path, "add", ".");
  git(path, "commit", "-qm", "base");
  return { path, baseTip: git(path, "rev-parse", "HEAD") };
}

function phaseFor(args: string[], repositoryPath = "/repo") {
  const opened: {
    options: Record<string, unknown>;
    task: unknown;
    setup: unknown;
    checks: unknown;
    correlation: unknown;
  }[] = [];
  const phase = conflictPhase({
    options: parseOptions(["--repo", "/repo", ...args]),
    pullRequest: 7,
    repositoryPath,
    stateDirectory: "/state",
    createPhaseRunner: (async (
      options: Record<string, unknown>,
      task: unknown,
      _state: string,
      checks: unknown,
      setup: unknown,
      correlation: unknown,
    ) => {
      opened.push({ options, task, checks, setup, correlation });
      return { run: async () => undefined };
    }) as never,
  });
  return { phase, opened };
}

test("a Sandcastle run's conflict phase uses the update-branch default model, saved with the run, and only its provider's credential", async () => {
  const { path, baseTip } = repositoryWithChecks();
  const { phase, opened } = phaseFor(
    [
      "--runner",
      "sandcastle",
      "--claude-token-file",
      "/token",
      "--codex-home",
      "/codex",
    ],
    path,
  );
  const selection = allowedModelSelection(DEFAULT_MODELS["update-branch"]);
  assert.deepEqual(phase.modelSelection, selection);
  assert.equal(phase.modelSelectionSource, "default for update-branch");
  const request = {
    runId: "update-branch-7-ab",
    snapshot: "1".repeat(40),
    baseTip,
  } as never;
  // Opening the runner is the phase's first step; the stub runner returns no result, so the phase fails after it.
  await phase.resolveConflict!(request).catch(() => undefined);
  const [{ options, task, checks, setup, correlation }] = opened as [
    (typeof opened)[number],
  ];
  assert.equal(options.claudeTokenFile, "/token");
  assert.equal(options.codexHome, undefined);
  assert.equal(options.model, selection.model);
  assert.equal(options.branch, "factory/update-branch-7-ab-conflict");
  assert.deepEqual(task, {
    id: "update-branch-7-ab-conflict",
    request: "Resolve the merge conflict of a pull request.",
    input: { head: "1".repeat(40) },
  });
  // The target's checks, from the base tip, satisfy the runner; the phase runs none and no setup.
  assert.deepEqual([checks, setup], [["node check.mjs"], []]);
  // The diff base is the base tip the phase starts beside, as the checks' is (`update-branch-diff-base.test.ts`).
  assert.deepEqual(correlation, {
    runId: "update-branch-7-ab-conflict",
    diffBase: baseTip,
  });
});

test("--provider and --model override the default", () => {
  const { phase } = phaseFor([
    "--runner",
    "sandcastle",
    "--provider",
    "codex",
    "--model",
    "gpt-6-luna",
    "--codex-home",
    "/codex",
  ]);
  assert.deepEqual(phase.modelSelection, {
    provider: "codex",
    model: "gpt-6-luna",
  });
  assert.equal(phase.modelSelectionSource, undefined);
});

test("a run with no Sandcastle runner has no conflict phase", () => {
  assert.deepEqual(phaseFor([]).phase, {});
});

test("a Sandcastle run with no model credential still builds, and only a conflict needs the credential", async () => {
  // A run that never conflicts (up to date, a clean merge) needs no model, so no credential flag either.
  const { phase, opened } = phaseFor(["--runner", "sandcastle"]);
  assert.equal(phase.modelSelection, undefined);
  await assert.rejects(
    phase.resolveConflict!({
      runId: "update-branch-7-ab",
      snapshot: "1".repeat(40),
    } as never),
    /requires --claude-token-file/u,
  );
  assert.deepEqual(opened, []);
});
