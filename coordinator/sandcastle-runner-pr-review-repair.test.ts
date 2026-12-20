// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// The configured checks on a pull request review's fix commits and the one repair turn (ADR 0019): the coordinator's
// checks are a callback the runner calls while the session is open; a failure the fix commits introduced is sent back to
// the fix turn's own session once. Fake model turns; no real model.
import assert from "node:assert/strict";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import { fixChecksNote, type FixChecksRecord } from "./review-fix-checks.ts";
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
    // The commits above the reviewed one, oldest first: the fix turn commits all but the last, the repair the last.
    chain = [FIXED, REPAIRED],
    repair = (move) => {
      move(chain.at(-1)!);
      return "done";
    },
    context = {},
    signal,
    list = LIST,
    fix = FIX,
    log = () => "",
  }: {
    chain?: string[];
    list?: string;
    fix?: string;
    // The paths `git log --name-only -z` prints for a range, given as `from..to`: each path ends with a NUL, and a commit
    // without a path adds nothing.
    log?: (range: string) => string;
    repair?: Reply;
    context?: Partial<PhaseContext>;
    signal?: AbortSignal;
  } = {},
) {
  const prompts: string[] = [];
  // The depth of each session a turn was resumed from: 0 is the review's own, 1 the list turn's, 2 the fix turn's.
  const resumedFrom: number[] = [];
  // Whether each resumed turn launched with a result schema.
  const schemaFlags: boolean[] = [];
  const asked: string[] = [];
  const records: FixChecksRecord[] = [];
  const commands: string[] = [];
  const replies: Array<Reply> = [
    () => list,
    (move) => {
      move(chain.at(-2)!);
      return fix;
    },
    repair,
  ];
  // Each later turn is a `sandbox.run` that resumes the review's session by its id; the session id is the one id of the
  // first turn, so the depth only counts the turns before it.
  const answer = async (prompt: string, depth: number) => {
    resumedFrom.push(depth);
    prompts.push(prompt);
    const reply = replies[prompts.length - 1]?.(move);
    if (reply === undefined) throw new Error("no turn scripted");
    if (reply instanceof Error)
      throw Object.assign(reply, { name: "AgentError" });
    return turn(reply);
  };
  const turn = (stdout: string): object => ({
    stdout,
    commits: [],
    iterations: [{ sessionId: "sess-1" }],
    // Present because the session can be resumed; a turn that used it would keep the first turn's launch flags.
    resume: async () => {
      throw new Error("a later turn must resume through sandbox.run");
    },
  });
  const harness = await agentPhaseHarness(
    (async (options: {
      agent: {
        buildPrintCommand: (input: {
          prompt: string;
          dangerouslySkipPermissions: boolean;
        }) => { command: string };
      };
      prompt?: string;
      resumeSession?: string;
    }) => {
      if (options.resumeSession === undefined) return turn("Reviewed.");
      schemaFlags.push(
        /--json-schema/u.test(
          options.agent.buildPrintCommand({
            prompt: "P",
            dangerouslySkipPermissions: true,
          }).command,
        ),
      );
      return answer(options.prompt!, resumedFrom.length);
    }) as never,
    { provider: "claude" },
  );
  const move: Move = (head, status = "") => {
    harness.sandbox.head = head;
    harness.sandbox.status = status;
  };
  harness.state.probeResult = (command) => {
    commands.push(command);
    if (command.startsWith("git rev-list")) {
      const [from, to] = command.split(" ").at(-1)!.split("..") as [
        string,
        string,
      ];
      const line = [harness.head, ...chain];
      const [a, b] = [line.indexOf(from), line.indexOf(to)];
      const between = a >= 0 && b > a ? line.slice(a + 1, b + 1) : [];
      return { exitCode: 0, stdout: `${between.join("\n")}\n`, stderr: "" };
    }
    if (command.startsWith("git log --diff-merges=separate --name-only"))
      return {
        exitCode: 0,
        stdout: log(command.split(" ").at(-1)!),
        stderr: "",
      };
    if (command.startsWith("git reset --hard"))
      move(command.split(" ").at(-1)!);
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
      schemaFlags,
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
  // The list and the fix turn have a result schema; the repair's reply is not read, so it has none.
  assert.deepEqual(run.schemaFlags, [true, true, false]);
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
  test(`a repair that ${name} is not checked, and the only fix commit is discarded`, async () => {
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

// Four fix commits and one repair commit above the reviewed one.
const CHAIN = ["1", "2", "3", "4", "5"].map((c) => c.repeat(40)) as [
  string,
  string,
  string,
  string,
  string,
];
const [C1, C2, C3, C4, C5] = CHAIN;
const pass = { passed: true };
const twoFindings = {
  list: block(
    JSON.stringify({
      result: "reviewed",
      findings: [finding, { ...finding, title: "Token is logged", line: 30 }],
    }),
  ),
  fix: block(
    JSON.stringify({
      result: "fixed",
      outcomes: [
        { number: 1, status: "fixed", commit: C1 },
        { number: 2, status: "fixed", commit: C4 },
      ],
    }),
  ),
  chain: CHAIN,
};

test("a failed repair steps back to the newest fix commit that passes, keeps the findings it carries and drops the rest", async () => {
  const run = await reviewWith([failure(), failure(), failure(), pass], {
    ...twoFindings,
  });
  assert.deepEqual(run.asked, [C4, C5, C3, C2]);
  assert.equal(run.prompts.length, 3, "no model turn for the walk");
  assert.equal(run.result.head, C2);
  assert.ok(run.commands.includes(`git reset --hard ${C2}`));
  assert.deepEqual(run.dispositions, ["fixed", "unresolved"]);
  assert.match(run.reasons[1]!, /dropped/u);
  assert.equal(run.records.length, 1);
  assert.equal(run.records[0]!.kept, true);
  assert.deepEqual(run.records[0]!.steppedBack, {
    head: C2,
    dropped: [C3, C4, C5],
    checked: [
      { commit: C3, passed: false },
      { commit: C2, passed: true },
    ],
  });
});

const uncleanRepairs: Array<[string, Reply]> = [
  [
    "leaves uncommitted changes",
    (move) => {
      move(C5, " M src/a.ts");
      return "done";
    },
  ],
  ["fails", () => new Error("the model failed")],
  ["makes no commit", () => "done"],
];
for (const [name, repair] of uncleanRepairs)
  test(`a repair that ${name} still steps back to the newest fix commit that passes`, async () => {
    const run = await reviewWith([failure(), failure(), pass], {
      ...twoFindings,
      repair,
    });
    assert.deepEqual(
      run.asked,
      [C4, C3, C2],
      "nothing of the repair is checked",
    );
    assert.equal(run.result.head, C2);
    assert.deepEqual(run.dispositions, ["fixed", "unresolved"]);
    assert.deepEqual(run.records[0]!.steppedBack, {
      head: C2,
      dropped: [C3, C4],
      checked: [
        { commit: C3, passed: false },
        { commit: C2, passed: true },
      ],
    });
  });

test("a finding whose commit is not one the fix turn made reads as unresolved after a step back", async () => {
  const run = await reviewWith([failure(), failure(), pass], {
    ...twoFindings,
    fix: block(
      JSON.stringify({
        result: "fixed",
        outcomes: [{ number: 1, status: "fixed", commit: "f".repeat(40) }],
      }),
    ),
  });
  assert.equal(run.result.head, C3);
  assert.equal(run.dispositions[0], "unresolved");
  assert.match(run.reasons[0]!, /dropped/u);
});

test("a finding that names no commit reads as unresolved after a step back", async () => {
  const run = await reviewWith([failure(), failure(), pass], {
    ...twoFindings,
    fix: block(
      JSON.stringify({
        result: "fixed",
        outcomes: [
          { number: 1, status: "fixed" },
          { number: 2, status: "fixed", commit: C1 },
        ],
      }),
    ),
  });
  assert.deepEqual(run.dispositions, ["unresolved", "fixed"]);
});

test("a finding that names its commit by a short id follows that commit after a step back", async () => {
  const run = await reviewWith([failure(), failure(), failure(), pass], {
    ...twoFindings,
    fix: block(
      JSON.stringify({
        result: "fixed",
        outcomes: [
          { number: 1, status: "fixed", commit: C1.slice(0, 7) },
          { number: 2, status: "fixed", commit: C4.slice(0, 7) },
        ],
      }),
    ),
  });
  assert.equal(run.result.head, C2);
  assert.deepEqual(run.dispositions, ["fixed", "unresolved"]);
});

test("everything is discarded when no fix commit passes", async () => {
  const run = await reviewWith(
    [failure(), failure(), failure(), failure(), failure()],
    { ...twoFindings },
  );
  assert.deepEqual(run.asked, [C4, C5, C3, C2, C1]);
  assert.equal(run.result.head, run.reviewed);
  assert.deepEqual(run.dispositions, ["unresolved", "unresolved"]);
  assert.equal(run.records[0]!.kept, false);
  assert.equal(run.records[0]!.steppedBack, undefined);
  assert.deepEqual(run.records[0]!.checkedBack, [
    { commit: C3, passed: false },
    { commit: C2, passed: false },
    { commit: C1, passed: false },
  ]);
});

test("a check that times out while stepping back discards everything and stops the walk", async () => {
  const run = await reviewWith(
    [failure(), failure(), failure({ kind: "timeout" }), pass],
    { ...twoFindings },
  );
  assert.deepEqual(run.asked, [C4, C5, C3]);
  assert.equal(run.result.head, run.reviewed);
  assert.equal(run.records[0]!.kept, false);
  assert.deepEqual(run.records[0]!.checkedBack, [
    { commit: C3, passed: false },
  ]);
});

test("a re-check failure that the fix commits did not introduce discards everything with no walk", async () => {
  const run = await reviewWith(
    [failure(), failure({ kind: "not-introduced" }), pass],
    { ...twoFindings },
  );
  assert.deepEqual(run.asked, [C4, C5]);
  assert.equal(run.result.head, run.reviewed);
});

test("the run's own abort while stepping back ends the phase", async () => {
  await assert.rejects(
    reviewWith([failure(), failure()], {
      ...twoFindings,
      context: {
        checkFixes: (() => {
          let calls = 0;
          return async () => {
            calls += 1;
            if (calls > 2) throw new Error("aborted");
            return failure() as never;
          };
        })(),
      },
    }),
    /aborted/u,
  );
});

const WORKFLOW = ".github/workflows/ci.yml";
const WORKFLOW_REASON =
  "The fix changes a workflow file, which the factory cannot push. Its changes were discarded.";

test("a fix commit that changes a workflow file is discarded before any check runs", async () => {
  const run = await reviewWith([], { log: () => `${WORKFLOW}\0` });
  assert.deepEqual(run.asked, []);
  assert.equal(run.result.head, run.reviewed);
  assert.deepEqual(run.dispositions, ["unresolved"]);
  assert.deepEqual(run.reasons, [WORKFLOW_REASON]);
  assert.ok(run.commands.includes(`git reset --hard ${run.reviewed}`));
});

test("a workflow change that a later fix commit reverts still discards the fixes", async () => {
  const run = await reviewWith([], {
    chain: [FIXED, REPAIRED],
    log: () => `src/a.ts\0${WORKFLOW}\0${WORKFLOW}\0`,
  });
  assert.deepEqual(run.asked, []);
  assert.deepEqual(run.reasons, [WORKFLOW_REASON]);
});

test("a repair commit that changes a workflow file is not kept, and the run steps back to the fix commit that passes", async () => {
  const run = await reviewWith([failure(), pass], {
    chain: [C1, C2, REPAIRED],
    log: (range) => (range.endsWith(REPAIRED) ? `${WORKFLOW}\0` : "src/a.ts\0"),
  });
  assert.equal(run.prompts.length, 3);
  assert.deepEqual(run.asked, [C2, C1]);
  assert.equal(run.result.head, C1);
  assert.deepEqual(run.records[0]!.steppedBack, {
    head: C1,
    dropped: [C2],
    checked: [{ commit: C1, passed: true }],
  });
});

test("a repair commit that changes a workflow file is recorded as dropped for it, with no commit, and the comment says so", async () => {
  const run = await reviewWith([failure()], {
    chain: [FIXED, REPAIRED],
    log: (range) => (range.endsWith(REPAIRED) ? `${WORKFLOW}\0` : "src/a.ts\0"),
  });
  const [recorded] = run.records;
  assert.deepEqual(recorded!.repair, {
    ran: true,
    passed: false,
    workflowFiles: true,
  });
  assert.match(
    fixChecksNote(recorded!),
    /repair, which changed a workflow file the factory cannot push and was dropped/u,
  );
});
