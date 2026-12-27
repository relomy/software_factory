// A phase whose resumed turn ended without returning never reports a partial token count as complete (#1449).
import assert from "node:assert/strict";
import test from "node:test";
import { unavailableModelCommands } from "./model-commands.ts";
import { composeRunRecord } from "./run-record.ts";

const COMMIT = "a".repeat(40);
const USAGE = {
  input: 1,
  output: 2,
  cacheRead: 3,
  cacheWrite: 4,
  peakContext: 5,
};
const FIRST_TURN = { sessionPath: "/s/a.jsonl", commands: [], usage: USAGE };
const RESUMED_TURN_LOST = unavailableModelCommands();

const implementationTokens = (modelCommands: unknown[]) =>
  composeRunRecord({
    taskId: "github-relomy-software-factory-issue-1449",
    status: "failed",
    sourceAssociation: { repo: "relomy/software-factory", issue: 1449 },
    startingCommit: COMMIT,
    executionConfig: {
      modelSelection: { provider: "claude", model: "claude-sonnet-5-5" },
    },
    history: [{ phase: "implementation", attempt: 1, modelCommands }],
  }).cost.phases[0]?.tokens;

const exploreTokens = (sessions: unknown[], terminationReason: string) =>
  composeRunRecord({
    kind: "explore",
    taskId: "explore-1",
    runId: "explore-1",
    repo: "relomy/software-factory",
    issue: 5,
    startingCommit: COMMIT,
    executionConfig: { modelSelection: { provider: "codex", model: "gpt-5" } },
    investigationOutcome: "inconclusive",
    terminationReason,
    exploration: { sessions },
  }).cost.phases[0]?.tokens;

test("a resumed turn that threw leaves the phase's tokens not reported", () => {
  assert.equal(
    implementationTokens([FIRST_TURN, RESUMED_TURN_LOST]),
    "not-reported",
  );
  assert.equal(
    exploreTokens([FIRST_TURN, RESUMED_TURN_LOST], "normal"),
    "not-reported",
  );
});

test("a resumed turn cut off by the deadline leaves the phase's tokens not reported", () => {
  assert.equal(
    exploreTokens([FIRST_TURN, RESUMED_TURN_LOST], "deadline"),
    "not-reported",
  );
});

test("a resumed turn that returned is counted once", () => {
  assert.deepEqual(implementationTokens([FIRST_TURN]), USAGE);
});
