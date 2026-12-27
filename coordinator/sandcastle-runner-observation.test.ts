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
import { asRecord } from "./sandcastle-runner-fakes.ts";
import type { RunnerOptions } from "./sandcastle-runner-fakes.ts";
import { asString, block } from "./sandcastle-runner-turn-fixtures.ts";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";

const IMPLEMENTED = block('{"result":"implemented","summary":"Spec"}');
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

type Fact = Record<string, unknown>;

const summarize = (facts: Fact[]) =>
  facts.map(({ kind, scope, sequence, turn, outcome, coverage, action }) => ({
    kind,
    ...(scope ? { scope } : {}),
    sequence,
    ...(turn ? { turn } : {}),
    outcome,
    ...(coverage ? { coverage } : {}),
    ...(action ? { action } : {}),
  }));

async function checksRun(
  extra?: Partial<RunnerOptions> & { provider?: "codex" },
) {
  const fixture = await nativeFixture();
  const facts: Fact[] = [];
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
      recordSourceGitNotes: () => {},
      observation: (fact: Fact) => facts.push(fact),
    });
    await runner.close();
    return { result, facts };
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
}

test("a Codex checks run observes model setup, head setup and the check", async () => {
  const { result, facts } = await checksRun({ provider: "codex" });
  assert.equal(asRecord(result).result, "passed");
  assert.deepEqual(summarize(facts), [
    { kind: "setup", scope: "model", sequence: 1, outcome: "completed" },
    { kind: "setup", scope: "head", sequence: 1, outcome: "completed" },
    { kind: "check", scope: "head", sequence: 1, outcome: "completed" },
  ]);
  for (const fact of facts)
    assert.ok(
      Date.parse(asString(fact.start)) <= Date.parse(asString(fact.end)),
    );
});

test("a Claude checks run observes no detail spans", async (t) => {
  withoutClaudeCodeTmpdir(t);
  const { result, facts } = await checksRun();
  assert.equal(asRecord(result).result, "passed");
  assert.deepEqual(facts, []);
});

async function implementationRun(
  extra: Partial<RunnerOptions> & { provider?: "codex" },
  { rollout }: { rollout: boolean },
) {
  const facts: Fact[] = [];
  let rolloutPath!: string;
  const harness = await agentPhaseHarness(async () => {
    if (rollout)
      await writeFile(
        rolloutPath,
        rolloutRecords()
          .map((record) => JSON.stringify(record))
          .join("\n"),
      );
    // An implementation must commit.
    harness.sandbox.head = "9".repeat(40);
    return {
      stdout: IMPLEMENTED,
      commits: [{ sha: "9".repeat(40) }],
      iterations: [{ sessionId: "sess-1" }],
    };
  }, extra);
  // Sandcastle copies the turn's rollout under the task's Codex home, where the runner looks it up by its session id.
  const sessions = harness.runner.codexSessionStorage.hostSessionsDir;
  await mkdir(sessions, { recursive: true, mode: 0o700 });
  rolloutPath = join(sessions, "rollout-1-sess-1.jsonl");
  harness.context.observation = (fact: Fact) => facts.push(fact);
  try {
    await harness.runner.run("implementation", harness.context);
    return facts;
  } finally {
    await harness.cleanup();
  }
}

test("a Codex model turn observes the turn and its recognized action", async () => {
  const facts = await implementationRun(
    { provider: "codex" },
    { rollout: true },
  );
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

// Even with a rollout file on disk, observation reads only a Codex turn's.
test("a Claude model turn observes no detail spans", async () => {
  const facts = await implementationRun({}, { rollout: true });
  assert.deepEqual(facts, []);
});
