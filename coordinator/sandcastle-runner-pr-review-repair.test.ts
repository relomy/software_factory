// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// The configured checks on a pull request review's fix commits and the one repair turn (ADR 0019): the coordinator's
// checks are a callback the runner calls while the session is open; a failure the fix commits introduced is sent back to
// the fix turn's own session once. Fake model turns; no real model.
import assert from "node:assert/strict";
import test from "node:test";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import { fixChecksNote, type FixChecksRecord } from "./review-fix-checks.ts";
import {
  FAILED_OUTPUT,
  FIXED,
  REPAIRED,
  failure,
  finding,
  reviewWith,
  type Reply,
} from "./sandcastle-runner-pr-review-fixtures.ts";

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
