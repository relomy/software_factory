// How the report words the coordinator's check attempts: re-checks after a passing or failed attempt, attempt numbers,
// and a failure whose attribution is unknown. Pure `buildRunReport` calls on recorded states.
import assert from "node:assert/strict";
import test from "node:test";
import { buildRunReport } from "./report.ts";
import type { RunReportState } from "./report.ts";
import { HEAD, NEXT } from "./report-fixtures.ts";
import type { ChecksFailedRun } from "./report-fixtures.ts";

test("contradictory model counts remain unverified beside the recorded passing check", () => {
  const summary = "Sandbox suite reported 3 errors; checks failed.";
  const body = buildRunReport({
    taskId: "truthful-report",
    status: "human-review",
    implementationReport: { summary },
    checkAttempts: [{ attempt: 1, result: "passed", head: NEXT }],
  } as RunReportState);
  const label = "Implementation summary (model-reported, unverified)";
  assert.ok(body.includes(`${label}\n\n${summary}`));
  assert.ok(
    body
      .split("\n")
      .includes(
        `- Checks passed for commit ${NEXT} (coordinator check attempt 1)`,
      ),
  );
});

test("later passing check attempt explains a re-check after a passing attempt", () => {
  const body = buildRunReport({
    taskId: "report-task",
    status: "human-review",
    checkAttempts: [
      { attempt: 1, result: "passed", head: HEAD },
      { attempt: 2, result: "passed", head: NEXT },
    ],
    reviewedHeads: [{ head: HEAD, resultHead: NEXT }],
  });
  assert.ok(
    body.includes(
      `Checks passed for commit ${NEXT} (re-checked after review commit; attempt 1 passed on ${HEAD})`,
    ),
  );
});

test("a passing check on a new commit reports a re-check without a linked review commit", () => {
  const body = buildRunReport({
    taskId: "report-task",
    status: "human-review",
    checkAttempts: [
      { attempt: 1, result: "passed", head: HEAD },
      { attempt: 2, result: "passed", head: NEXT },
    ],
    reviewedHeads: [{ head: HEAD }],
  });
  assert.ok(
    body
      .split("\n")
      .includes(
        `- Checks passed for commit ${NEXT} (re-checked; attempt 1 passed on ${HEAD})`,
      ),
    body,
  );
});

test("later checks describe prior outcomes without inventing a review or failure", () => {
  for (const result of ["error", "question"]) {
    const body = buildRunReport({
      taskId: "report-task",
      status: "human-review",
      checkAttempts: [
        { attempt: 1, result, head: HEAD },
        { attempt: 2, result: "passed", head: NEXT },
      ],
    });
    assert.ok(body.includes(`after attempt 1 ${result} on ${HEAD}`), body);
    assert.ok(!body.includes("after review commit"));
  }
});

test("later passing check attempt says it follows a failed attempt", () => {
  const body = buildRunReport({
    taskId: "report-task",
    status: "human-review",
    checkAttempts: [
      { attempt: 1, result: "failed", head: HEAD },
      { attempt: 2, result: "passed", head: NEXT },
    ],
  });
  assert.ok(
    body.includes(
      `Checks passed for commit ${NEXT} (coordinator check attempt 2, after failed attempt 1)`,
    ),
  );
});

test("first check attempt keeps the coordinator attempt wording", () => {
  const body = buildRunReport({
    taskId: "report-task",
    status: "human-review",
    checkAttempts: [{ attempt: 1, result: "passed", head: NEXT }],
  });
  assert.ok(
    body.includes(
      `Checks passed for commit ${NEXT} (coordinator check attempt 1)`,
    ),
  );
});

test("a numbered check without a predecessor reports its attempt number", () => {
  const body = buildRunReport({
    taskId: "report-task",
    status: "human-review",
    checkAttempts: [{ attempt: 2, result: "passed", head: NEXT }],
  });
  assert.ok(
    body
      .split("\n")
      .includes(
        `- Checks passed for commit ${NEXT} (coordinator check attempt 2)`,
      ),
    body,
  );
});

// A checks-failed state whose only failure is unknown for the given reason, as the engine records it.
function unknownState(
  reason: string | undefined,
  evidence: unknown,
): ChecksFailedRun {
  return {
    taskId: "unknown-task",
    status: "checks-failed",
    startingCommit: "1".repeat(40),
    currentHead: "3".repeat(40),
    checkAttempts: [
      {
        attempt: 1,
        head: "3".repeat(40),
        result: "failed",
        attribution: [
          { check: "check-02", attribution: "unknown", reason, evidence },
        ],
      },
    ],
    baselineChecks: { commit: "1".repeat(40) },
    history: [],
  };
}

test("an unknown failure is reported in plain words with its reason and evidence, never as main being red", () => {
  const commit = "1".repeat(40);
  const expected: [reason: string, evidence: unknown, line: string][] = [
    [
      "baseline-setup-failed",
      { commit, command: "npm ci", exitCode: 1 },
      "- check-02 fails on 3333333. Whether this run broke it is unknown" +
        ": setup failed on 1111111 (`npm ci` exited 1), so no check ran on the starting commit",
    ],
    [
      "baseline-setup-failed",
      { commit, command: "npm ci", timedOutAfterMs: 300000 },
      "setup failed on 1111111 (`npm ci` timed out after 300000ms), so no check ran on the starting commit",
    ],
    [
      "baseline-error",
      { commit, message: "worktree creation failed" },
      "the re-run on the starting commit 1111111 failed to complete (worktree creation failed)",
    ],
    [
      "no-baseline",
      { commit },
      "the head is the starting commit 1111111, so there is no baseline to compare with",
    ],
  ];
  for (const [reason, evidence, line] of expected) {
    const body = buildRunReport(
      unknownState(reason, evidence) as RunReportState,
    );
    assert.ok(body.includes(line), `${reason}: ${line}\n${body}`);
    assert.doesNotMatch(body, /Main is already red|main is red/i);
    assert.doesNotMatch(body, /verified by re-running/);
  }
});

test("a recorded unknown attribution without a reason still reports as unknown", () => {
  const state = unknownState(undefined, undefined);
  delete state.checkAttempts[0]!.attribution[0]!.reason;
  delete state.checkAttempts[0]!.attribution[0]!.evidence;
  const body = buildRunReport(state as RunReportState);
  assert.match(
    body,
    /- check-02 fails on 3333333\. Whether this run broke it is unknown$/m,
  );
});

// Checks no longer return a question, so no run records `baseline-question`; a record saved before reads as one with
// no reason.
test("a recorded baseline-question reason reports as unknown with no reason", () => {
  const body = buildRunReport(
    unknownState("baseline-question", {
      commit: "1".repeat(40),
    }) as RunReportState,
  );
  assert.match(
    body,
    /- check-02 fails on 3333333\. Whether this run broke it is unknown$/m,
  );
  assert.doesNotMatch(body, /asked a question/u);
});

// A checks-failed state with the configured commands and the given attributions, as the engine records them.
function attributedState(
  attribution: ChecksFailedRun["checkAttempts"][number]["attribution"],
  checkCommands?: string[],
) {
  return {
    ...unknownState(undefined, undefined),
    ...(checkCommands ? { executionConfig: { checkCommands } } : {}),
    checkAttempts: [
      { attempt: 1, head: "3".repeat(40), result: "failed", attribution },
    ],
  } as RunReportState;
}

test("a failing check is named by its command and says who broke it", () => {
  const commands = ["npm run lint", "npm run check"];
  const line = (attribution: string, reason?: string) =>
    buildRunReport(
      attributedState([{ check: "check-02", attribution, reason }], commands),
    )
      .split("\n")
      .filter((text) => text.startsWith("- ") && text.includes("fails on"))
      .join("\n");
  assert.equal(
    line("introduced"),
    "- `npm run check` fails on 3333333 and passes on the starting commit, so this run broke it.",
  );
  assert.equal(
    line("pre-existing"),
    "- `npm run check` fails on 3333333 and already failed on the starting commit, so it was not corrected.",
  );
  assert.ok(
    line("unknown").startsWith(
      "- `npm run check` fails on 3333333. Whether this run broke it is unknown",
    ),
  );
});

test("a command holding @, * and a backtick renders as one intact code span", () => {
  const command = "npm i @scope/pkg * `date`";
  const body = buildRunReport(
    attributedState(
      [{ check: "check-01", attribution: "introduced" }],
      [command],
    ),
  );
  assert.ok(
    body.includes(
      "- ``" +
        " " +
        command +
        " " +
        "`` fails on 3333333 and passes on the starting commit, so this run broke it.",
    ),
    body,
  );
});

test("an unknown failure keeps its reason beside the command", () => {
  const body = buildRunReport(
    attributedState(
      [
        {
          check: "check-01",
          attribution: "unknown",
          reason: "no-baseline",
          evidence: { commit: "1".repeat(40) },
        },
      ],
      ["npm run check"],
    ),
  );
  assert.ok(
    body.includes(
      "- `npm run check` fails on 3333333. Whether this run broke it is unknown: the head is the starting commit 1111111",
    ),
    body,
  );
});

test("a failed setup is named as setup, not as a check command", () => {
  const body = buildRunReport(
    attributedState(
      [{ check: "setup", attribution: "introduced" }],
      ["npm run check"],
    ),
  );
  assert.ok(
    body.includes(
      "- Setup fails on 3333333 and passes on the starting commit, so this run broke it.",
    ),
    body,
  );
});

test("two failing checks each get their own command", () => {
  const body = buildRunReport(
    attributedState(
      [
        { check: "check-01", attribution: "introduced" },
        { check: "check-02", attribution: "pre-existing" },
      ],
      ["npm run lint", "npm test"],
    ),
  );
  assert.match(body, /^- `npm run lint` fails on 3333333 and passes/m);
  assert.match(body, /^- `npm test` fails on 3333333 and already failed/m);
});

test("a saved run without the commands names the check by its number", () => {
  const body = buildRunReport(
    attributedState([{ check: "check-01", attribution: "introduced" }]),
  );
  assert.ok(
    body.includes(
      "- check-01 fails on 3333333 and passes on the starting commit, so this run broke it.",
    ),
    body,
  );
});

test("a passing run's Verified facts list every configured check command, in order", () => {
  const checkCommands = [
    "npm run lint",
    "npm run typecheck",
    "npm run boundaries",
    "npm run docs:paths",
    `node -e "${"x".repeat(100)}" <!-- m -->`,
  ];
  const body = buildRunReport({
    taskId: "report-task",
    status: "human-review",
    executionConfig: { runner: "fixture", checkCommands },
    checkAttempts: [{ attempt: 1, result: "passed", head: NEXT }],
  } as RunReportState);
  const facts = body.slice(body.indexOf("### Verified facts"));
  assert.ok(
    facts.includes(
      `- Configured checks: \`npm run lint\`, \`npm run typecheck\`, \`npm run boundaries\`, \`npm run docs:paths\`, \`node -e "${"x".repeat(100)}" <\\!-- m -->\``,
    ),
  );
});

test("Verified facts name no configured checks when the run saved none or its check did not pass", () => {
  const facts = (state: Partial<RunReportState>) => {
    const body = buildRunReport({
      taskId: "report-task",
      status: "human-review",
      ...state,
    } as RunReportState);
    return body.slice(body.indexOf("### Verified facts"));
  };
  const executionConfig = { runner: "fixture", checkCommands: ["npm test"] };
  assert.doesNotMatch(
    facts({ checkAttempts: [{ attempt: 1, result: "passed", head: NEXT }] }),
    /Configured checks/,
  );
  assert.doesNotMatch(
    facts({
      executionConfig,
      checkAttempts: [{ attempt: 1, result: "failed", head: NEXT }],
    }),
    /Configured checks/,
  );
});
