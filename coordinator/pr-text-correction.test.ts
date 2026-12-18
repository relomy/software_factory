// A run through the real runner, with the model's turns scripted: pull request text or a result that survives
// normalization and the shape Continuation gets one correction turn in the same session, before any GitHub write; a
// model that fixes it continues to publication, one that does not ends `invalid-pr-text` or `invalid-result`.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { buildRunReport } from "./report.ts";
import { prTextFields } from "./pull-request-text-fixtures.ts";
import { runWithRealRunner } from "./sandcastle-runner-prompt-example-fixtures.ts";
import type { ModelReply } from "./sandcastle-runner-prompt-example-fixtures.ts";
import type { PhaseContext } from "./run-task-types.ts";

interface Entry {
  phase: string;
  continuation?: { kind: string };
  correctionTurn?: { kind: string; evidence: unknown[] };
  invalidResult?: { turns: unknown[] };
  result?: { prTextNormalizations?: string[] };
}
interface RunState {
  status: string;
  reasonKind?: string;
  reasonPhase?: string;
  reason?: string;
  prTitle?: string;
  prBody?: string;
  history: Entry[];
}
type Call = [string, { body: string }];

const asRunState = (state: unknown) => state as RunState;

// `runWithRealRunner`, with the state and the tracker calls typed as these tests read them.
async function runWithRealRunnerTyped(
  phase: string,
  reply: (context: PhaseContext) => ModelReply,
) {
  const { state, calls, resumePrompts } = await runWithRealRunner(phase, reply);
  return { state: asRunState(state), calls: calls as Call[], resumePrompts };
}

const implemented = (extra = {}) => ({
  result: {
    result: "implemented",
    summary: "Did it.",
    ...prTextFields,
    ...extra,
  },
  commit: true,
});
const reviewed = (extra = {}) => ({
  result: {
    result: "reviewed",
    summary: "**Code changed:** 1 fix",
    details: "Spec\n- ok",
    prSummary: "Reviewed change\n\n```text\nsave\n```",
    prEvidence: "Reviewed evidence",
    prMergeDanger: "Reviewed danger",
    ...extra,
  },
  commit: true,
});
const BROKEN_BLOCK = {
  stdout: '<factory-result>{"result":"implemented"</factory-result>',
  commit: false,
};
const created = (calls: Call[]) => calls.filter(([kind]) => kind === "create");
const entry = (state: RunState, phase: string): Entry => {
  const found = state.history.find((candidate) => candidate.phase === phase);
  assert.ok(found, `a ${phase} history entry`);
  return found;
};
const editOf = (calls: Call[]) => {
  const call = calls.find(([kind]) => kind === "edit");
  assert.ok(call, "a PR edit");
  return call[1];
};

test("implementation PR text that breaks a rule is corrected in-session and the run publishes", async () => {
  const { state, calls } = await runWithRealRunnerTyped(
    "implementation",
    () => ({
      ...implemented({ prEvidence: "" }),
      then: implemented({ summary: "Did it, text fixed." }),
    }),
  );
  assert.equal(state.status, "human-review");
  assert.equal(created(calls).length, 1);
  assert.equal(state.prTitle, prTextFields.prTitle);
  assert.match(state.prBody ?? "", /## Evidence\n\nBefore and after\n/u);
  assert.equal(entry(state, "implementation").correctionTurn?.kind, "pr-text");
  assert.equal(
    state.history.filter((item) => item.phase === "implementation").length,
    1,
  );
});

test("implementation PR text that is still broken after the correction turn ends invalid-pr-text before a draft", async () => {
  const { state, calls } = await runWithRealRunnerTyped(
    "implementation",
    () => ({
      ...implemented({ prEvidence: "" }),
      then: implemented({ prEvidence: "" }),
    }),
  );
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "invalid-pr-text");
  assert.equal(state.reasonPhase, "implementation");
  assert.equal(state.reason, "Result requires a non-empty prEvidence");
  assert.deepEqual(created(calls), []);
  assert.equal(entry(state, "implementation").correctionTurn?.kind, "pr-text");
});

test("a reviewer commit's PR text that breaks a rule is corrected in-session and the PR is edited", async () => {
  const { state, calls } = await runWithRealRunnerTyped("review", () => ({
    ...reviewed({ prMergeDanger: "Closes #5" }),
    then: reviewed({ prMergeDanger: "Fixed danger" }),
  }));
  assert.equal(state.status, "human-review");
  const edit = editOf(calls);
  assert.match(edit.body, /## Merge Danger\n\nFixed danger\n/u);
  assert.equal(entry(state, "review").correctionTurn?.kind, "pr-text");
});

test("a review's correction turn does not ask for a prTitle, and the corrected result is accepted", async () => {
  const { state, resumePrompts } = await runWithRealRunnerTyped(
    "review",
    () => ({
      ...reviewed({ prMergeDanger: "Closes #5" }),
      then: reviewed({ prMergeDanger: "Fixed danger" }),
    }),
  );
  assert.equal(state.status, "human-review");
  assert.equal(resumePrompts.length, 1);
  assert.doesNotMatch(resumePrompts[0] ?? "", /prTitle/u);
  assert.match(
    resumePrompts[0] ?? "",
    /prSummary, prEvidence and prMergeDanger/u,
  );
});

test("a stray prTitle in a review's corrected result is ignored", async () => {
  const { state, calls } = await runWithRealRunnerTyped("review", () => ({
    ...reviewed({ prMergeDanger: "Closes #5" }),
    then: reviewed({ prMergeDanger: "Fixed danger", prTitle: "stray title" }),
  }));
  assert.equal(state.status, "human-review");
  assert.notEqual(state.prTitle, "stray title");
  assert.doesNotMatch(editOf(calls).body, /stray title/u);
});

test("an implementation's correction turn asks for a one-line prTitle and the three sections", async () => {
  const { resumePrompts } = await runWithRealRunnerTyped(
    "implementation",
    () => ({
      ...implemented({ prEvidence: "" }),
      then: implemented(),
    }),
  );
  assert.match(
    resumePrompts[0] ?? "",
    /prTitle, prSummary, prEvidence and prMergeDanger as plain strings \(prTitle on one line/u,
  );
});

test("a reviewer commit without PR text is sent back once, and ends invalid-pr-text if it still has none", async () => {
  const bare = { ...reviewed(), result: { result: "reviewed", summary: "s" } };
  const { state, calls } = await runWithRealRunnerTyped("review", () => ({
    ...bare,
    then: bare,
  }));
  assert.equal(state.status, "failed");
  assert.equal(state.reasonKind, "invalid-pr-text");
  assert.equal(state.reasonPhase, "review");
  assert.equal(
    calls.some(([kind]) => kind === "edit"),
    false,
  );
  assert.equal(entry(state, "review").correctionTurn?.kind, "pr-text");
});

test("a reviewer's closing directive is stripped, with no correction turn, and the strip is recorded", async () => {
  const { state, calls } = await runWithRealRunnerTyped("review", () =>
    reviewed({ prSummary: "Reviewed change\nCloses #5\n\n```text\nsave\n```" }),
  );
  assert.equal(state.status, "human-review");
  const edit = editOf(calls);
  assert.doesNotMatch(edit.body, /#5/u);
  assert.equal(entry(state, "review").correctionTurn, undefined);
  assert.deepEqual(entry(state, "review").result?.prTextNormalizations, [
    'prSummary: stripped the issue-closing directive "Closes #5"',
  ]);
});

test("an invalid result the Continuation fixes spends no correction turn", async () => {
  const { state } = await runWithRealRunnerTyped("implementation", () => ({
    ...BROKEN_BLOCK,
    then: implemented(),
  }));
  assert.equal(state.status, "human-review");
  const item = entry(state, "implementation");
  assert.equal(item.continuation?.kind, "invalid");
  assert.equal(item.correctionTurn, undefined);
});

test("an invalid result that survives the Continuation is fixed by the correction turn and the run publishes", async () => {
  const { state, calls } = await runWithRealRunnerTyped(
    "implementation",
    () => ({
      ...BROKEN_BLOCK,
      then: { ...BROKEN_BLOCK, then: implemented() },
    }),
  );
  assert.equal(state.status, "human-review");
  assert.equal(created(calls).length, 1);
  const item = entry(state, "implementation");
  assert.equal(item.continuation?.kind, "invalid");
  assert.equal(item.correctionTurn?.kind, "invalid-result");
  assert.equal(item.correctionTurn?.evidence.length, 2);
  assert.equal(
    state.history.filter((candidate) => candidate.phase === "implementation")
      .length,
    1,
  );
});

test("an invalid result that also survives the correction turn ends invalid-result", async () => {
  const { state, calls } = await runWithRealRunnerTyped(
    "implementation",
    () => ({
      ...BROKEN_BLOCK,
      then: { ...BROKEN_BLOCK, then: BROKEN_BLOCK },
    }),
  );
  assert.equal(state.status, "failed");
  assert.equal(state.reasonKind, "invalid-result");
  assert.deepEqual(created(calls), []);
  const item = entry(state, "implementation");
  assert.equal(item.correctionTurn?.kind, "invalid-result");
  assert.equal(item.invalidResult?.turns.length, 3);
});

test("the report says a phase was corrected and what the coordinator normalized", () => {
  const report = buildRunReport({
    taskId: "t",
    status: "human-review",
    events: [],
    history: [
      {
        phase: "implementation",
        status: "completed",
        correctionTurn: {
          kind: "pr-text",
          reason: "Result requires a non-empty prEvidence",
        },
        result: {
          prTextNormalizations: ["prTitle: kept its first line only"],
        },
      },
    ],
  });
  assert.match(
    report,
    /resumed once more to correct its pull request text \(Result requires a non-empty prEvidence\)/u,
  );
  assert.match(
    report,
    /normalized the pull request text: prTitle: kept its first line only/u,
  );
});

test("the report does not call a result unusable when the phase asked for an extra correction", () => {
  const report = buildRunReport({
    taskId: "t",
    status: "human-review",
    events: [],
    history: [
      {
        phase: "implementation",
        status: "completed",
        correctionTurn: {
          kind: "extra",
          reason: "the phase asked for a follow-up",
        },
      },
    ],
  });
  assert.match(
    report,
    /resumed once more to correct its result \(the phase asked for a follow-up\)/u,
  );
});
