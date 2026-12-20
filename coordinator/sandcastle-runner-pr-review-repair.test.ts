// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// The configured checks on a pull request review's fix commits and the one repair turn (ADR 0019): the coordinator's
// checks are a callback the runner calls while the session is open; a failure the fix commits introduced is sent back to
// the fix turn's own session once. Fake model turns; no real model.
import assert from "node:assert/strict";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";
import type { FixChecksRecord } from "./review-fix-checks.ts";
import type { PhaseContext } from "./run-task-types.ts";

const FIXED = "9".repeat(40);
const REPAIRED = "6".repeat(40);
const FAILED_OUTPUT =
  "check-01 exited with code 1\n> npm run lint\nsrc/a.ts is too long";

const finding = {
  axis: "spec",
  title: "Retry never stops",
  path: "src/a.ts",
  line: 12,
  body: "A revoked token retries forever.",
  severity: "required",
  confirmed: true,
};
const LIST = block(JSON.stringify({ result: "reviewed", findings: [finding] }));
const FIX = block(
  JSON.stringify({
    result: "fixed",
    outcomes: [{ number: 1, status: "fixed", commit: FIXED }],
  }),
);

type Move = (head: string, status?: string) => void;
type Reply = (move: Move) => string | Error;

const failure = (extra: Record<string, unknown> = {}) => ({
  passed: false,
  kind: "introduced",
  check: "check-01",
  command: "npm run lint",
  finding: FAILED_OUTPUT,
  output: FAILED_OUTPUT,
  ...extra,
});

// A review whose fix turn commits FIXED and whose repair turn replies `repair`, with the coordinator's checks giving
// each verdict in turn, one for each head they are asked about.
async function reviewWith(
  verdicts: unknown[],
  {
    repair = (move) => {
      move(REPAIRED);
      return "done";
    },
    context = {},
    signal,
    list = LIST,
    fix = FIX,
  }: {
    list?: string;
    fix?: string;
    repair?: Reply;
    context?: Partial<PhaseContext>;
    signal?: AbortSignal;
  } = {},
) {
  const prompts: string[] = [];
  // The depth of each session a turn was resumed from: 0 is the review's own, 1 the list turn's, 2 the fix turn's.
  const resumedFrom: number[] = [];
  const asked: string[] = [];
  const records: FixChecksRecord[] = [];
  const commands: string[] = [];
  const replies: Array<Reply> = [
    () => list,
    (move) => {
      move(FIXED);
      return fix;
    },
    repair,
  ];
  const turn = (stdout: string, depth: number): object => ({
    stdout,
    commits: [],
    iterations: [{ sessionId: "sess-1" }],
    resume: async (prompt: string) => {
      resumedFrom.push(depth);
      prompts.push(prompt);
      const reply = replies[prompts.length - 1]?.(move);
      if (reply === undefined) throw new Error("no turn scripted");
      if (reply instanceof Error)
        throw Object.assign(reply, { name: "AgentError" });
      return turn(reply, depth + 1);
    },
  });
  const harness = await agentPhaseHarness(
    (async () => turn("Reviewed.", 0)) as ModelTurn,
    { provider: "claude" },
  );
  const move: Move = (head, status = "") => {
    harness.sandbox.head = head;
    harness.sandbox.status = status;
  };
  harness.state.probeResult = (command) => {
    commands.push(command);
    if (command.startsWith("git rev-list")) {
      const range = command.split(" ").at(-1)!;
      const answers: Record<string, string> = {
        [`${harness.head}..${FIXED}`]: FIXED,
        [`${harness.head}..${REPAIRED}`]: `${FIXED}\n${REPAIRED}`,
        [`${FIXED}..${REPAIRED}`]: REPAIRED,
      };
      return { exitCode: 0, stdout: `${answers[range] ?? ""}\n`, stderr: "" };
    }
    if (command.startsWith("git reset --hard")) move(harness.head);
    return { exitCode: 0, stdout: "factory-heredoc-probe\n", stderr: "" };
  };
  try {
    const result = (await harness.runner.run("review", {
      ...harness.context,
      prReview: true,
      checkFixes: async (head: string) => {
        asked.push(head);
        return verdicts[asked.length - 1] as never;
      },
      recordFixChecks: async (record: FixChecksRecord) => {
        records.push(record);
      },
      ...context,
      ...(signal ? { signal } : {}),
    } as never)) as {
      head: string;
      findings: Array<{ disposition: string; reason?: string }>;
    };
    return {
      result,
      prompts,
      resumedFrom,
      asked,
      records,
      commands,
      reviewed: harness.head,
      dispositions: result.findings.map(({ disposition }) => disposition),
      reasons: result.findings.map(({ reason }) => reason),
    };
  } finally {
    await harness.cleanup();
  }
}

const record = (extra: Partial<FixChecksRecord>, kind = "introduced") => ({
  head: FIXED,
  failure: failure({ kind }),
  repair: { ran: false, why: kind },
  kept: false,
  ...extra,
});

test("fix commits that pass the checks are kept with no repair turn and nothing recorded", async () => {
  const run = await reviewWith([{ passed: true }]);
  assert.deepEqual(run.asked, [FIXED]);
  assert.equal(run.prompts.length, 2);
  assert.equal(run.result.head, FIXED);
  assert.deepEqual(run.dispositions, ["fixed"]);
  assert.deepEqual(run.records, []);
});

test("a failure the fix commits introduced is sent once to the fix turn's own session, and the repair is kept when the checks pass again", async () => {
  const run = await reviewWith([failure(), { passed: true }]);
  assert.deepEqual(run.asked, [FIXED, REPAIRED]);
  assert.equal(run.prompts.length, 3);
  assert.deepEqual(run.resumedFrom, [0, 1, 2]);
  assert.match(
    run.prompts[2]!,
    /The coordinator ran the configured checks on your commits, and they failed:/u,
  );
  assert.ok(run.prompts[2]!.includes(FAILED_OUTPUT));
  assert.equal(run.result.head, REPAIRED);
  assert.deepEqual(run.dispositions, ["fixed"]);
  assert.equal(
    run.commands.some((command) => command.startsWith("git reset --hard")),
    false,
  );
  assert.deepEqual(run.records, [
    record({
      repair: { ran: true, commit: REPAIRED, passed: true },
      kept: true,
    }),
  ]);
});

test("everything is discarded when the checks still fail after the one repair, and no second repair is asked", async () => {
  const run = await reviewWith([failure(), failure()]);
  assert.equal(run.prompts.length, 3);
  assert.equal(run.result.head, run.reviewed);
  assert.deepEqual(run.dispositions, ["unresolved"]);
  assert.ok(
    run.commands.includes(`git reset --hard ${run.reviewed}`),
    "the fix commits and the repair commit are discarded",
  );
  assert.deepEqual(run.records, [
    record({ repair: { ran: true, commit: REPAIRED, passed: false } }),
  ]);
});

test("what is recorded when the re-check still fails is the failure that remains, not the first one", async () => {
  const remaining = failure({
    check: "check-02",
    command: "npm run typecheck",
    finding: "check-02 exited with code 2\n> tsc\nsrc/a.ts(1,1): bad type",
    output: "check-02 exited with code 2\n> tsc\nsrc/a.ts(1,1): bad type",
  });
  const run = await reviewWith([failure(), remaining]);
  assert.equal(run.prompts.length, 3);
  assert.equal(run.records.length, 1);
  assert.equal(run.records[0]!.failure.check, "check-02");
  assert.equal(run.records[0]!.failure.command, "npm run typecheck");
  assert.equal(run.records[0]!.head, FIXED);
  assert.deepEqual(run.records[0]!.repair, {
    ran: true,
    commit: REPAIRED,
    passed: false,
  });
});

for (const kind of ["not-introduced", "hook-gate", "timeout"])
  test(`a ${kind} failure discards the fix commits with no repair`, async () => {
    const run = await reviewWith([failure({ kind })]);
    assert.equal(run.prompts.length, 2);
    assert.equal(run.result.head, run.reviewed);
    assert.deepEqual(run.dispositions, ["unresolved"]);
    assert.deepEqual(run.records, [record({}, kind)]);
  });

for (const [remaining, repairs] of [
  [60_000, false],
  [3_600_000, true],
] as const)
  test(`with ${remaining / 60_000} minutes of the run left, ${repairs ? "a repair starts" : "no repair starts"}`, async () => {
    const run = await reviewWith([failure(), { passed: true }], {
      context: { deadlineAt: Date.now() + remaining },
    });
    assert.equal(run.prompts.length, repairs ? 3 : 2);
    assert.equal(run.result.head, repairs ? REPAIRED : run.reviewed);
    assert.deepEqual(
      run.records.map(({ repair }) => (repair.ran ? "ran" : repair.why)),
      repairs ? ["ran"] : ["too-little-time"],
    );
  });

const unclean: Array<[string, Reply]> = [
  [
    "leaves uncommitted changes",
    (move) => {
      move(REPAIRED, " M src/a.ts");
      return "done";
    },
  ],
  ["fails", () => new Error("the model failed")],
  [
    "makes no commit",
    (move) => {
      move(FIXED);
      return "done";
    },
  ],
];
for (const [name, repair] of unclean)
  test(`a repair that ${name} has everything discarded and is not checked`, async () => {
    const run = await reviewWith([failure(), { passed: true }], { repair });
    assert.equal(run.result.head, run.reviewed);
    assert.deepEqual(run.dispositions, ["unresolved"]);
    assert.deepEqual(run.asked, [FIXED]);
    assert.equal(run.records[0]!.repair.ran, true);
    assert.equal(run.records[0]!.kept, false);
  });

test("the repair's reply is ignored: a reply that is not a result is no reason to discard a repair that passes", async () => {
  const run = await reviewWith([failure(), { passed: true }], {
    repair: (move) => {
      move(REPAIRED);
      return "<factory-result>not json</factory-result>";
    },
  });
  assert.equal(run.result.head, REPAIRED);
});

test("the run's own abort during the repair ends the phase", async () => {
  const controller = new AbortController();
  await assert.rejects(
    reviewWith([failure()], {
      signal: controller.signal,
      repair: () => {
        controller.abort();
        return new Error("aborted");
      },
    }),
  );
});

test("a finding the fix turn itself left unresolved keeps its own reason when the fix commits are discarded", async () => {
  const second = { ...finding, title: "Token is logged", line: 30 };
  const run = await reviewWith([failure({ kind: "not-introduced" })], {
    list: block(
      JSON.stringify({ result: "reviewed", findings: [finding, second] }),
    ),
    fix: block(
      JSON.stringify({
        result: "fixed",
        outcomes: [
          { number: 1, status: "fixed", commit: FIXED },
          { number: 2, status: "unresolved", reason: "Needs a schema change." },
        ],
      }),
    ),
  });
  assert.equal(run.result.head, run.reviewed);
  assert.deepEqual(run.dispositions, ["unresolved", "unresolved"]);
  assert.deepEqual(run.reasons, [
    "The fix commits failed the configured checks. Its changes were discarded.",
    "Needs a schema change.",
  ]);
});
