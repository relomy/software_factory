// The result of the implement run's review (ADR 0021) through the run entry point: findings with the pull request
// review's shape, a list and a check in the comment's details, the standards review's section, a corrected description
// and the final checks on a fix commit. Fake runner results built with the runner's own result builder; the fake tracker
// records what the operator would see. Never GitHub.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  commit,
  environment,
  fakeTracker,
  options,
  prText,
  task,
} from "./final-review-fixture.ts";
import type { TrackerEvent } from "./final-review-fixture.ts";
import { editAt } from "./final-review-calls-fixture.ts";
import { prReviewResult, type ListedFinding } from "./pr-review-result.ts";
import type { PhaseContext } from "./run-task-types.ts";
import type { ReviewGate } from "./review-gate.ts";
import type { StandardsReviewRecord } from "./standards-review-comment.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const TEXT =
  '1. "Retry stops when the token is revoked"\n\nPoint 1 is not met (src/a.ts:12). Met: 2.';
const finding = (extra: Partial<ListedFinding> = {}): ListedFinding => ({
  axis: "spec",
  title: "Retry never stops",
  path: "src/a.ts",
  line: 12,
  body: "A revoked token retries forever.",
  severity: "required",
  confirmed: true,
  ...extra,
});
const DESCRIPTION = {
  prSummary: "Stops the retry loop.\n\n```text\nretry -> stop\n```",
  prEvidence: "The new test fails before and passes after.",
  prMergeDanger: "**Door:** two-way",
};
const unresolved = (reason: string) => ({
  outcomes: new Map([
    [1, { number: 1, status: "unresolved" as const, reason }],
  ]),
  commits: [] as string[],
});

interface Script {
  findings: ListedFinding[];
  fix?: Parameters<typeof prReviewResult>[0]["fix"];
  standards?: StandardsReviewRecord;
  // The review leaves a commit, and the head the checks run on.
  commitText?: string;
  checksFailOnReviewed?: boolean;
}

async function implementRun({
  findings,
  fix,
  standards = { ran: true, verdict: "PASS", text: "Standards: PASS" },
  commitText,
  checksFailOnReviewed = false,
}: Script) {
  const events: TrackerEvent[] = [];
  let state!: Awaited<ReturnType<typeof runTask>>;
  let implemented = "";
  let reviewed: string | undefined;
  await environment(async ({ work, stateDirectory }) => {
    implemented = await commit(work, "two\n");
    const runner = {
      async run(phase: string, context: PhaseContext) {
        if (context.baseline) return { result: "passed" };
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks")
          return checksFailOnReviewed && context.head === reviewed
            ? { result: "failed", findings: ["broken by the fix"] }
            : { result: "passed" };
        if (phase === "correction")
          return {
            result: "implemented",
            head: await commit(work, "corrected\n"),
          };
        await context.recordStandardsReview?.(standards);
        if (commitText) reviewed = await commit(work, commitText);
        return {
          ...prReviewResult({ prose: TEXT, findings, fix }),
          ...(reviewed ? { head: reviewed } : {}),
          reviewedHead: context.currentHead,
        };
      },
    };
    state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events)),
    );
    git(work, "status", "--short");
  });
  const comments = events.flatMap((event) =>
    Array.isArray(event) && event[0] === "comment" ? [event[1].body] : [],
  );
  return {
    state,
    events,
    comment: comments.at(-1) ?? "",
    implemented,
    reviewed,
  };
}

const readied = (events: TrackerEvent[]) =>
  events.some((event) => Array.isArray(event) && event[0] === "ready");

test("a required finding left unresolved keeps the pull request a draft, and the comment shows the list and the check", async () => {
  const run = await implementRun({
    findings: [finding()],
    fix: unresolved("Needs a decision on the key"),
  });
  assert.equal(run.state.status, "needs-human");
  assert.equal(readied(run.events), false);
  assert.match(run.comment, /The pull request stays a draft/u);
  assert.match(run.comment, /Check before merging/u);
  assert.match(run.comment, /Retry never stops/u);
  // The list followed by the check, in the details.
  assert.match(run.comment, /Point 1 is not met \(src\/a\.ts:12\)/u);
  assert.doesNotMatch(run.comment, /Rules this review wanted/u);
});

test("a point that could not be settled is shown and does not hold the pull request", async () => {
  const run = await implementRun({
    findings: [
      finding({
        title: "Unclear limit",
        confirmed: false,
        severity: "required",
      }),
    ],
  });
  assert.equal(run.state.status, "human-review");
  assert.equal(readied(run.events), true);
  assert.match(run.comment, /Check before merging/u);
  assert.match(run.comment, /Suspected, not confirmed/u);
  assert.match(run.comment, /Unclear limit/u);
  assert.doesNotMatch(run.comment, /stays a draft/u);
});

test("a standards breach held as a required finding keeps the draft, and a smell marked fix never holds", async () => {
  const breach = implementRun({
    findings: [finding({ axis: "standards", title: "Breaks a written rule" })],
    fix: unresolved("The code does not bear it out."),
  });
  const smell = implementRun({
    findings: [
      finding({
        axis: "standards",
        title: "A smell to fix",
        severity: "optional",
      }),
    ],
    fix: unresolved("Left."),
  });
  const [held, free] = await Promise.all([breach, smell]);
  assert.equal(held.state.status, "needs-human");
  assert.equal(free.state.status, "human-review");
});

test("the comment names a standards review that did not run, and shows one that did", async () => {
  const none = await implementRun({ findings: [], standards: { ran: false } });
  assert.match(none.comment, /did not run/iu);
  // Nothing else in the run reads the standards, so the comment does not claim it.
  assert.doesNotMatch(none.comment, /the review checked/u);
  const ran = await implementRun({
    findings: [],
    standards: {
      ran: true,
      verdict: "CHANGES REQUESTED",
      text: "1. Rule A is broken.\n\nStandards: CHANGES REQUESTED",
    },
  });
  assert.match(ran.comment, /CHANGES REQUESTED/u);
  assert.match(ran.comment, /Rule A is broken/u);
});

test("a description corrected with no commit edits the pull request and keeps the head", async () => {
  const run = await implementRun({
    findings: [
      finding({ title: "The body claims a test", severity: "optional" }),
    ],
    fix: {
      outcomes: new Map([[1, { number: 1, status: "fixed" as const }]]),
      commits: [],
      description: DESCRIPTION,
    },
  });
  assert.equal(run.state.status, "human-review");
  assert.equal(run.state.currentHead, run.implemented);
  const edit = editAt(run.events, 1);
  assert.match(edit.body, /## Summary\n\nStops the retry loop\./u);
  assert.equal(edit.title, undefined);
});

test("a description corrected with a fix commit is pushed with the commit", async () => {
  const run = await implementRun({
    findings: [finding()],
    commitText: "three\n",
    fix: {
      outcomes: new Map([[1, { number: 1, status: "fixed" as const }]]),
      commits: ["c".repeat(40)],
      description: DESCRIPTION,
    },
  });
  assert.equal(run.state.status, "human-review");
  assert.equal(run.state.currentHead, run.reviewed);
  assert.match(editAt(run.events, 1).body, /Stops the retry loop\./u);
});

test("a fix commit that fails the final checks enters correction as before", async () => {
  const run = await implementRun({
    findings: [finding()],
    commitText: "three\n",
    checksFailOnReviewed: true,
    fix: {
      outcomes: new Map([[1, { number: 1, status: "fixed" as const }]]),
      commits: ["c".repeat(40)],
    },
  });
  assert.equal(run.state.correctionCycles, 1);
  assert.equal(run.state.status, "human-review");
});

test("an issue-closing directive in a corrected description does not reach the pull request", async () => {
  const run = await implementRun({
    findings: [finding({ severity: "optional" })],
    fix: {
      outcomes: new Map([[1, { number: 1, status: "fixed" as const }]]),
      commits: [],
      description: {
        ...DESCRIPTION,
        prEvidence: `${DESCRIPTION.prEvidence}\nCloses #5`,
      },
    },
  });
  assert.equal(run.state.status, "human-review");
  const { body } = editAt(run.events, 1);
  assert.match(body, /Stops the retry loop\./u);
  assert.doesNotMatch(body, /#5/u);
});

test("a smell marked fix, once fixed, is counted in the run record with its severity and type", async () => {
  const run = await implementRun({
    findings: [
      finding({
        axis: "standards",
        title: "A smell to fix",
        severity: "optional",
        mistakeType: "duplication-readability",
      }),
    ],
    commitText: "tidied\n",
    fix: {
      outcomes: new Map([[1, { number: 1, status: "fixed" as const }]]),
      commits: ["1234567"],
    },
  });
  const { reviewGate } = run.state as { reviewGate?: ReviewGate };
  assert.equal(reviewGate?.findings, 1);
  assert.equal(reviewGate?.fixed, 1);
  assert.deepEqual(reviewGate?.fixes, [
    { severity: "optional", mistakeType: "duplication-readability" },
  ]);
});
