import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  observeCodexTurn,
  observeOperation,
  observeSetup,
} from "./phase-observations.ts";

type Fact = {
  kind: string;
  scope?: string;
  sequence?: number;
  turn?: number;
  action?: string;
  outcome?: string;
  coverage?: string;
  start: string;
  end: string;
};

const facts: Fact[] = [];
const collect = () => {
  facts.length = 0;
  return (fact: Record<string, unknown>) => facts.push(fact as Fact);
};

test("an operation is measured around its work and reports the outcome its result implies", async () => {
  const observe = collect();
  const result = await observeOperation(
    observe,
    { kind: "check", scope: "head", sequence: 2 },
    async () => ({ exitCode: 3 }),
    ({ exitCode }: { exitCode: number }) =>
      exitCode === 0 ? "completed" : "failed",
  );
  assert.deepEqual(result, { exitCode: 3 });
  assert.equal(facts.length, 1);
  const [fact] = facts as [Fact];
  assert.deepEqual(
    [fact.kind, fact.scope, fact.sequence, fact.outcome],
    ["check", "head", 2, "failed"],
  );
  assert.ok(Date.parse(fact.start) <= Date.parse(fact.end));
});

test("an operation that throws is observed as failed and its error propagates", async () => {
  const observe = collect();
  await assert.rejects(
    observeOperation(
      observe,
      { kind: "check" },
      async () => {
        throw new Error("boom");
      },
      () => "completed",
    ),
    /boom/,
  );
  assert.equal(facts[0]!.outcome, "failed");
});

test("an operation without an observer just runs its work", async () => {
  assert.equal(
    await observeOperation(
      undefined,
      {},
      async () => "done",
      () => "completed",
    ),
    "done",
  );
});

test("setup observation reports only finished records with their exit code", () => {
  const observe = collect();
  observeSetup(observe, "model", { event: "started", commandIndex: 1 });
  assert.deepEqual(facts, []);
  const finished = {
    event: "finished",
    commandIndex: 4,
    startedAt: "2026-11-20T12:00:00.000Z",
    finishedAt: "2026-11-20T12:00:03.000Z",
    exitCode: 0,
  };
  observeSetup(observe, "model", finished);
  observeSetup(observe, "head", { ...finished, exitCode: 9 });
  assert.deepEqual(facts, [
    {
      kind: "setup",
      scope: "model",
      sequence: 4,
      start: finished.startedAt,
      end: finished.finishedAt,
      outcome: "completed",
      exitCode: 0,
    },
    {
      kind: "setup",
      scope: "head",
      sequence: 4,
      start: finished.startedAt,
      end: finished.finishedAt,
      outcome: "failed",
      exitCode: 9,
    },
  ]);
  assert.doesNotThrow(() => observeSetup(undefined, "model", finished));
});

const stamp = () => new Date().toISOString();
const exec = (id: string, command: string) => [
  {
    timestamp: stamp(),
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      name: "exec",
      call_id: id,
      input: `tools.exec_command({cmd:${JSON.stringify(command)}})`,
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
        command: ["/bin/zsh", "-lc", command],
        status: "completed",
        exit_code: 0,
      },
    },
  },
  {
    timestamp: stamp(),
    type: "response_item",
    payload: { type: "custom_tool_call_output", call_id: id, output: [] },
  },
];
const tool = (name: string) => ({
  timestamp: stamp(),
  type: "response_item",
  payload: { type: "custom_tool_call", name, call_id: `${name}-1`, input: "" },
});

// Runs one observed turn whose model writes `records` to its rollout during the turn.
interface TurnOptions {
  sessions?: string[];
  find?: () => Promise<{ path?: string }>;
}

async function turnWith(
  t: TestContext,
  records: () => unknown[],
  { sessions = ["s1"], find }: TurnOptions = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "factory-turn-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "rollout.jsonl");
  const observe = collect();
  const lookups: string[] = [];
  const result = await observeCodexTurn(
    observe,
    1,
    async () => {
      await writeFile(
        path,
        records()
          .map((r) => JSON.stringify(r))
          .join("\n"),
      );
      return { iterations: sessions.map((sessionId) => ({ sessionId })) };
    },
    find ??
      (async (id: string) => {
        lookups.push(id);
        return { path };
      }),
  );
  return { result, lookups };
}
const turnFact = () => facts.find(({ kind }) => kind === "turn") as Fact;
const actionFacts = () => facts.filter(({ kind }) => kind === "action");

test("a turn with a readable rollout reports its actions under available coverage", async (t) => {
  const { lookups } = await turnWith(t, () => [
    ...exec("a", "npm test"),
    ...exec("b", "git status"),
  ]);
  assert.deepEqual(lookups, ["s1"]);
  assert.equal(turnFact().coverage, "available");
  assert.equal(turnFact().outcome, "completed");
  assert.deepEqual(
    actionFacts().map(({ turn, sequence, action }) => [turn, sequence, action]),
    [
      [1, 1, "npm-test"],
      [1, 2, "git-status"],
    ],
  );
});

test("a turn that dropped actions to the 32-call cap reports partial coverage", async (t) => {
  await turnWith(t, () =>
    Array.from({ length: 33 }, (_, index) =>
      exec(`c${index}`, "npm test"),
    ).flat(),
  );
  assert.equal(turnFact().coverage, "partial");
  assert.equal(actionFacts().length, 32);
});

test("a turn that ignored a non-exec tool reports partial coverage", async (t) => {
  await turnWith(t, () => [tool("apply_patch"), ...exec("a", "npm test")]);
  assert.equal(turnFact().coverage, "partial");
  assert.equal(actionFacts().length, 1);
});

for (const [name, options] of [
  ["no session", { sessions: [] }],
  ["more than one session", { sessions: ["s1", "s2"] }],
  [
    "a session lookup that fails",
    {
      find: async () => {
        throw new Error("gone");
      },
    },
  ],
  ["a session without a rollout path", { find: async () => ({}) }],
] as [string, TurnOptions][])
  test(`${name} reports unknown coverage and no actions`, async (t) => {
    const { result } = await turnWith(t, () => exec("a", "npm test"), options);
    assert.ok(result);
    assert.equal(turnFact().coverage, "unknown");
    assert.deepEqual(actionFacts(), []);
  });

test("a failed turn is observed as failed and its error propagates", async () => {
  const observe = collect();
  await assert.rejects(
    observeCodexTurn(
      observe,
      2,
      async () => {
        throw new Error("model failed");
      },
      async () => assert.fail("no session lookup after a failed turn"),
    ),
    /model failed/,
  );
  assert.equal(turnFact().outcome, "failed");
  assert.equal(turnFact().sequence, 2);
  assert.equal(turnFact().coverage, "unknown");
});

test("a turn without an observer just runs its work", async () => {
  assert.equal(
    await observeCodexTurn(
      undefined,
      1,
      async () => "done",
      async () => {
        assert.fail("no lookup without an observer");
      },
    ),
    "done",
  );
});
