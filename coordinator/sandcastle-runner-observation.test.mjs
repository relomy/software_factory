// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import {
  nativeFixture,
  nativeRunner,
  setupSandbox,
} from "./sandcastle-runner-native-fixtures.ts";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";

const claude = { provider: "claude", model: "sonnet" };
const REVIEWED = block('{"result":"reviewed","summary":"Spec"}');
const stamp = () => new Date().toISOString();

// The rollout a Codex turn leaves behind when it runs one known command.
const rolloutRecords = () => [
  {
    timestamp: stamp(),
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      name: "exec",
      call_id: "call-1",
      input: 'tools.exec_command({cmd:"npm test"})',
    },
  },
  {
    timestamp: stamp(),
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: {
        type: "CommandExecution",
        source: "unified_exec_startup",
        command: ["/bin/zsh", "-lc", "npm test"],
        status: "completed",
        exit_code: 0,
      },
    },
  },
  {
    timestamp: stamp(),
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: "call-1",
      output: [],
    },
  },
];

const summarize = (facts) =>
  facts.map(({ kind, scope, sequence, turn, outcome, coverage, action }) => ({
    kind,
    ...(scope ? { scope } : {}),
    sequence,
    ...(turn ? { turn } : {}),
    outcome,
    ...(coverage ? { coverage } : {}),
    ...(action ? { action } : {}),
  }));

async function checksRun(extra) {
  const fixture = await nativeFixture();
  const facts = [];
  try {
    const runner = nativeRunner(
      fixture,
      async () => setupSandbox(fixture),
      [],
      { setup: ["npm ci"], ...extra },
    );
    const result = await runner.run("checks", {
      currentHead: fixture.head,
      checkAttempt: 1,
      observation: (fact) => facts.push(fact),
    });
    await runner.close();
    return { result, facts };
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
}

test("a Codex checks run observes model setup, head setup and the check", async () => {
  const { result, facts } = await checksRun();
  assert.equal(result.result, "passed");
  assert.deepEqual(summarize(facts), [
    { kind: "setup", scope: "model", sequence: 1, outcome: "completed" },
    { kind: "setup", scope: "head", sequence: 1, outcome: "completed" },
    { kind: "check", scope: "head", sequence: 1, outcome: "completed" },
  ]);
  for (const fact of facts)
    assert.ok(Date.parse(fact.start) <= Date.parse(fact.end));
});

test("a Claude checks run observes no detail spans", async (t) => {
  withoutClaudeCodeTmpdir(t);
  const { result, facts } = await checksRun({
    modelSelection: claude,
    codexHome: undefined,
  });
  assert.equal(result.result, "passed");
  assert.deepEqual(facts, []);
});

async function reviewRun(extra, { rollout }) {
  const facts = [];
  let rolloutPath;
  const harness = await agentPhaseHarness(async () => {
    if (rollout)
      await writeFile(
        rolloutPath,
        rolloutRecords()
          .map((record) => JSON.stringify(record))
          .join("\n"),
      );
    return {
      stdout: REVIEWED,
      commits: [],
      iterations: [{ sessionId: "sess-1" }],
    };
  }, extra);
  // Sandcastle copies the turn's rollout under the task's Codex home, where the runner looks it up by its session id.
  await mkdir(join(harness.codexHome, "sessions"), { mode: 0o700 });
  rolloutPath = join(harness.codexHome, "sessions", "rollout-1-sess-1.jsonl");
  harness.context.observation = (fact) => facts.push(fact);
  try {
    await harness.runner.run("review", harness.context);
    return facts;
  } finally {
    await harness.cleanup();
  }
}

test("a Codex model turn observes the turn and its recognized action", async () => {
  const facts = await reviewRun({}, { rollout: true });
  assert.deepEqual(summarize(facts), [
    { kind: "turn", sequence: 1, outcome: "completed", coverage: "available" },
    {
      kind: "action",
      sequence: 1,
      turn: 1,
      outcome: "completed",
      action: "npm-test",
    },
  ]);
});

test("a Claude model turn observes no detail spans", async (t) => {
  withoutClaudeCodeTmpdir(t);
  const fixture = await nativeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const tokenFile = join(fixture.root, "token");
  await writeFile(tokenFile, "fake-token", { mode: 0o600 });
  const facts = await reviewRun(
    {
      modelSelection: claude,
      codexHome: undefined,
      claudeTokenFile: tokenFile,
    },
    { rollout: true },
  );
  assert.deepEqual(facts, []);
});
