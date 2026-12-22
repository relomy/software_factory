// The conflict phase `update-branch` is wired with: which model it runs and what the runner it opens is given.
import assert from "node:assert/strict";
import test from "node:test";
import { parseOptions } from "./cli-options.ts";
import { conflictPhase } from "./update-branch-command.ts";

function phaseFor(args: string[]) {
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
    repositoryPath: "/repo",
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
  const { phase, opened } = phaseFor([
    "--runner",
    "sandcastle",
    "--claude-token-file",
    "/token",
    "--codex-home",
    "/codex",
  ]);
  assert.deepEqual(phase.modelSelection, {
    provider: "claude",
    model: "claude-sonnet-5-5",
  });
  assert.equal(phase.modelSelectionSource, "default for update-branch");
  const request = {
    runId: "update-branch-7-ab",
    snapshot: "1".repeat(40),
  } as never;
  // Opening the runner is the phase's first step; the stub runner returns no result, so the phase fails after it.
  await phase.resolveConflict!(request).catch(() => undefined);
  const [{ options, task, checks, setup, correlation }] = opened as [
    (typeof opened)[number],
  ];
  assert.equal(options.claudeTokenFile, "/token");
  assert.equal(options.codexHome, undefined);
  assert.equal(options.model, "claude-sonnet-5-5");
  assert.equal(options.branch, "factory/update-branch-7-ab-conflict");
  assert.deepEqual(task, {
    id: "update-branch-7-ab-conflict",
    input: { head: "1".repeat(40) },
  });
  assert.deepEqual([checks, setup], [[], []]);
  assert.deepEqual(correlation, { runId: "update-branch-7-ab-conflict" });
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
