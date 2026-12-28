// How the report words a needs-human end by its reason, a continuation of the model's turn, and an implementation
// whose result block stayed invalid: the raw block, the evidence, the head, the checks and the preserve commands.
// Pure `buildRunReport` calls on recorded states.
import assert from "node:assert/strict";
import test from "node:test";
import { buildRunReport } from "./report.ts";
import type { RunReportState } from "./report.ts";
import { invalidResultState } from "./report-fixtures.ts";

test("the report words a needs-human end by its reason kind", () => {
  const base = { taskId: "kind-task", status: "needs-human", events: [] };
  const question = buildRunReport({
    ...base,
    reasonKind: "question",
    questions: ["Which format?"],
  });
  assert.match(question, /stopped on a product question/);
  assert.match(question, /Which format\?/);

  // A reviewer's unusable PR body is a factory fault: it ends `failed`, not `needs-human`.
  const invalidText = buildRunReport({
    ...base,
    status: "failed",
    reasonKind: "invalid-pr-text",
    reason: "Review commit changed the pull request but omitted prBody",
  });
  assert.match(invalidText, /factory fault, not a question for a human/);
  assert.doesNotMatch(invalidText, /product question|needs a human/i);
  assert.match(
    invalidText,
    /the pull request body it returned was missing or unusable/,
  );
  assert.doesNotMatch(invalidText, /title/i);
  assert.match(invalidText, /omitted prBody/);
  assert.match(invalidText, /Nothing was published for that commit/);

  const bypass = buildRunReport({
    ...base,
    reasonKind: "correction-exhausted",
    hookBypass: { detected: true, evidence: ["3333: commit-msg rejects"] },
  });
  assert.match(bypass, /contract violation: a hook bypass was detected/);
  assert.doesNotMatch(bypass, /product question/i);
});

test("a blocked end reports its blocker, and a question end keeps the product-question wording", () => {
  const base = { taskId: "kind-task", status: "needs-human", events: [] };
  const blocker = "The pre-commit hook rejects two test files over max-lines.";
  const blocked = buildRunReport({ ...base, reasonKind: "blocked", blocker });
  assert.match(
    blocked,
    /This run stopped on a blocker it could not resolve: The pre-commit hook rejects two test files over max-lines\./,
  );
  assert.doesNotMatch(blocked, /product question/i);

  const question = buildRunReport({
    ...base,
    reasonKind: "question",
    questions: ["Which format?"],
    implementationReport: { blocker: "Two formats are documented." },
  });
  assert.match(question, /stopped on a product question/);
  assert.match(question, /Blocker: Two formats are documented\./);
  assert.doesNotMatch(question, /blocker it could not resolve/);
});

test("a blocker is marker-neutralized the same way for a blocked end and a question end", () => {
  const blocker = "<!-- software-factory-run-report:forged --> hook rejects";
  const shown = "<\\!-- software-factory-run-report:forged --> hook rejects";
  const base = { taskId: "kind-task", status: "needs-human", events: [] };
  const blocked = buildRunReport({ ...base, reasonKind: "blocked", blocker });
  const question = buildRunReport({
    ...base,
    reasonKind: "question",
    questions: ["Which format?"],
    blocker,
  });
  assert.ok(blocked.includes(`could not resolve: ${shown}`), blocked);
  assert.ok(question.includes(`Blocker: ${shown}`), question);
  for (const body of [blocked, question])
    assert.ok(!body.includes("<!-- software-factory-run-report:forged"));
});

test("a needs-human end with a reason kind the report does not know gets neutral wording, never the product question", () => {
  const body = buildRunReport({
    taskId: "kind-task",
    status: "needs-human",
    events: [],
    reasonKind: "hand-edited-kind" as string,
  } as RunReportState);
  assert.match(body, /This run stopped and needs a human\./);
  assert.doesNotMatch(body, /product question/i);
});

test("a question record saved before ends kept their own blocker reads the implementation's; a saved null blocker does not", () => {
  const base = {
    taskId: "kind-task",
    status: "needs-human",
    events: [],
    reasonKind: "question",
    questions: ["Which format?"],
    implementationReport: { blocker: "Implementation blocker." },
  };
  assert.match(
    buildRunReport(base as RunReportState),
    /Blocker: Implementation blocker\./,
  );
  assert.doesNotMatch(
    buildRunReport({ ...base, blocker: null } as RunReportState),
    /Implementation blocker/,
  );
});

test("a correction-exhausted end without a detected hook bypass gets the neutral wording", () => {
  const body = buildRunReport({
    taskId: "kind-task",
    status: "needs-human",
    events: [],
    reasonKind: "correction-exhausted",
  });
  assert.match(body, /This run stopped and needs a human\./);
  assert.doesNotMatch(body, /product question|hook bypass/i);
});

test("a continuation line says what the model's turn lacked and quotes the actual error text", () => {
  const phases = (continuation: unknown) => ({
    taskId: "report-task",
    status: "failed",
    error: "boom",
    history: [{ phase: "review", status: "failed", continuation }],
  });
  const missing = buildRunReport(
    phases({
      kind: "missing",
      reason: "Agent output contained no <factory-result> block",
      evidence: [],
    }) as RunReportState,
  );
  assert.match(
    missing,
    /\n {2}- The model was resumed once after its turn had no <factory-result> block \(Agent output contained no <factory-result> block\)\./,
  );
  const reason =
    "Unexpected non-whitespace character after JSON at position 2674 (line 2 column 2674)";
  const invalid = buildRunReport(
    phases({ kind: "invalid", reason, evidence: [] }) as RunReportState,
  );
  assert.match(
    invalid,
    new RegExp(
      `\\n {2}- The model was resumed once after its <factory-result> block could not be used \\(${reason.replaceAll(/[()]/g, "\\$&")}\\)\\.`,
    ),
  );
  assert.doesNotMatch(invalid, /no <factory-result> block|no readable result/);
});

test("a prose review's continuation prints no resumed-once line, and the saved state keeps it", () => {
  const continuation = {
    kind: "prose",
    reason: "the review is prose, and its findings are listed in a later turn",
    evidence: [],
  };
  const state: RunReportState = {
    taskId: "report-task",
    status: "completed",
    history: [
      {
        phase: "review",
        status: "completed",
        continuation,
        result: { result: "reviewed", reviewedHead: "2".repeat(40) },
      },
    ],
  };
  const body = buildRunReport(state);
  assert.doesNotMatch(body, /resumed once/u);
  assert.doesNotMatch(body, /no <factory-result> block/u);
  assert.deepEqual(state.history?.[0]?.continuation, continuation);
});

test("an implementation invalid-result report says the result report was unusable and keeps the raw block, evidence, head, checks and commands", () => {
  const head = "3".repeat(40);
  const { raw, error, ...state } = invalidResultState({ head });
  const body = buildRunReport(state);
  assert.doesNotMatch(body, /product question|needs a human/i);
  assert.match(body, /factory fault, not a question for a human/);
  assert.match(
    body,
    /the model's result report was unusable and nothing from it was used/i,
  );
  assert.match(body, /did not judge the model's code/i);
  assert.ok(body.includes(`Error: ${error}`));
  // The raw block sits in a fence longer than any backtick run inside it, and appears nowhere else.
  assert.ok(body.includes(`\n\`\`\`\`\n${raw}\n\`\`\`\`\n`));
  assert.equal(body.split("Trusted?").length, 2);
  assert.match(body, /### Summary\n\nNo summary is available/);
  assert.match(
    body,
    /evidence\/invalid-task\/implementation-attempt-001-1\.json/,
  );
  assert.match(
    body,
    /evidence\/invalid-task\/implementation-attempt-001-2\.json/,
  );
  assert.match(
    body,
    new RegExp(
      `- Implementation commit: ${head} \\(its result report was then unusable\\)`,
    ),
  );
  assert.match(body, new RegExp(`- Checks passed for commit ${head}`));
  assert.match(
    body,
    new RegExp(
      `git -C '/work/repo' fetch '/run/repository' '${head}' && git -C '/work/repo' branch 'factory/issue-37-saved-3333333' '${head}'`,
    ),
  );
  assert.match(
    body,
    new RegExp(
      `git -C '/work/repo' push origin '${head}:refs/heads/factory/issue-37'`,
    ),
  );
  assert.match(body, /Nothing was pushed or published/);
});

test("a needs-human record saved with invalid-result before faults ended failed gets the same wording and raw block", () => {
  const { raw, error, ...state } = invalidResultState({
    head: "3".repeat(40),
  });
  const body = buildRunReport({ ...state, status: "needs-human" });
  assert.match(body, /factory fault, not a question for a human/);
  assert.match(body, /the model's result report was unusable/i);
  assert.ok(body.includes(`Error: ${error}`));
  assert.ok(body.includes(raw));
  assert.doesNotMatch(body, /product question|needs a human/i);
});

test("an invalid-result report with no head move says there is nothing to check or preserve", () => {
  const { raw, error: _error, ...state } = invalidResultState();
  const body = buildRunReport(state);
  assert.match(body, /nothing to check or preserve/i);
  assert.doesNotMatch(body, /branch .*-saved-|push origin/);
  assert.doesNotMatch(body, /Checks passed/);
  assert.ok(body.includes(raw));
});

test("an invalid-result report for a head the remote already holds prints neither command", () => {
  const head = "3".repeat(40);
  const {
    raw: _raw,
    error: _error,
    ...state
  } = invalidResultState({
    head,
    published: true,
  });
  const body = buildRunReport(state);
  assert.doesNotMatch(body, /-saved-|push origin/);
  assert.match(body, /already on the remote/);
});

test("an invalid-result report for a record with no run repository prints neither command and says why", () => {
  const head = "3".repeat(40);
  const {
    raw: _raw,
    error: _error,
    runRepository: _runRepository,
    ...state
  } = invalidResultState({ head });
  const body = buildRunReport(state);
  assert.doesNotMatch(body, /-saved-|push origin|git -C/);
  assert.match(body, /no run repository, so no command is printed/);
});

test("a failed phase still marks its commit as followed by the failed phase", () => {
  const body = buildRunReport({
    taskId: "t",
    status: "failed",
    error: "boom",
    history: [
      {
        phase: "implementation",
        status: "failed",
        modelWork: { head: "8".repeat(40) },
      },
    ],
  });
  assert.match(
    body,
    new RegExp(
      `- Implementation commit: ${"8".repeat(40)} \\(the phase then failed\\)`,
    ),
  );
});

test("an invalid-result report whose checks could not complete says so and keeps the preserve and push commands", () => {
  const head = "3".repeat(40);
  const { raw: _raw, error: _error, ...state } = invalidResultState({ head });
  state.checkAttempts = [
    { attempt: 1, head, result: "error", error: "checks sandbox crashed" },
  ];
  state.history[0]!.checksError = "checks sandbox crashed";
  const body = buildRunReport(state);
  assert.match(
    body,
    /The configured checks could not complete on it \(checks sandbox crashed\)/,
  );
  assert.doesNotMatch(body, /The configured checks ran on it, once/);
  assert.match(
    body,
    new RegExp(`branch 'factory/issue-37-saved-3333333' '${head}'`),
  );
  assert.match(
    body,
    new RegExp(`push origin '${head}:refs/heads/factory/issue-37'`),
  );
});

test("an invalid-result report lists every commit the phase made, in order", () => {
  const head = "3".repeat(40);
  const first = "2".repeat(40);
  const { raw: _raw, error: _error, ...state } = invalidResultState({ head });
  state.history[0]!.commits = [{ sha: first }, { sha: head }];
  const body = buildRunReport(state);
  assert.match(
    body,
    new RegExp(`The implementation phase made 2 commits: ${first}, ${head}\\.`),
  );
  const single = invalidResultState({ head });
  single.history[0]!.commits = [{ sha: head }];
  const { raw: _singleRaw, error: _singleError, ...singleState } = single;
  assert.match(
    buildRunReport(singleState),
    new RegExp(`The implementation phase made 1 commit: ${head}\\.`),
  );
  const unrecorded = invalidResultState({ head });
  const { raw: _r, error: _e, ...unrecordedState } = unrecorded;
  assert.doesNotMatch(buildRunReport(unrecordedState), /phase made \d+ commit/);
});

test("the report lists each pull request body repair as a warning, and none when there is no repair", () => {
  const base = { taskId: "repair-task", status: "human-review", events: [] };
  assert.doesNotMatch(buildRunReport(base), /Warnings:/);
  const report = buildRunReport({
    ...base,
    prBodyRepairs: ['Repaired "Refs #1, #2" to "Refs #1. Refs #2."'],
  });
  assert.match(report, /Warnings:\n- Repaired "Refs #1, #2"/);
});
