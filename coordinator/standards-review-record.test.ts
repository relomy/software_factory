// The standards review (ADR 0020) through the run entry point: its session's commands stay out of the record the audit
// is checked against while its usage stays in the run's record, and the review comment shows it in one collapsed
// section, redacted and with markers neutralised, or says that it did not run.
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
import { commentAt } from "./final-review-calls-fixture.ts";
import type { StandardsReviewRecord } from "./standards-review-comment.ts";
import type { PhaseContext } from "./run-task-types.ts";

const covered = {
  criterion: "Posts one comment",
  evidence: "tested",
  location: "a.test.ts: posts one comment",
  redRun: {
    command: "npm test -- a.test.ts",
    exitCode: 1,
    reverted: "reverted src/a.ts to the base",
  },
};
const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };

async function review(standards: StandardsReviewRecord | undefined) {
  let comment = "";
  let state: Awaited<ReturnType<typeof runTask>> | undefined;
  await environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    state = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (phase === "implementation")
            return { result: "implemented", head: implemented, ...prText };
          if (phase === "checks") return { result: "passed" };
          // The standards session ran the command the review claims; only the review session's own commands count.
          await context.captureEvidence!({
            standardsReview: true,
            modelCommands: {
              provider: "claude",
              sessionPath: "/s/standards.jsonl",
              usage,
              commands: [
                { command: "npm test -- a.test.ts", exitCode: 1, error: true },
                { command: "npm test -- a.test.ts", exitCode: 0 },
              ],
            },
          });
          if (standards) await context.recordStandardsReview!(standards);
          await context.captureEvidence!({
            modelCommands: {
              provider: "claude",
              sessionPath: "/s/review.jsonl",
              usage,
              commands: [{ command: "git diff", exitCode: 0 }],
            },
          });
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
            head: context.currentHead,
            findings: [],
            criteria: [covered],
            testFilesRead: [],
          };
        },
      },
      stateDirectory,
      options(work, fakeTracker(events)),
    );
    const names = events.map((event) =>
      Array.isArray(event) ? event[0] : event,
    );
    comment = commentAt(events, names.indexOf("comment")).body;
  });
  return { state: state!, comment };
}

test("the standards session's commands are not the record the audit is checked against", async () => {
  const { state, comment } = await review({
    ran: true,
    verdict: "PASS",
    text: "Standards: PASS",
  });
  assert.equal(
    (state.reviewCriteria as { evidence: string }[])[0]!.evidence,
    "inferred",
  );
  assert.match(comment, /Downgraded from tested to inferred/u);
});

test("both sessions stay in the phase's record, so usage counts both", async () => {
  const { state } = await review({ ran: false });
  const entry = (
    state.history as Array<{
      phase: string;
      modelCommands?: Array<{ sessionPath: string; standardsReview?: true }>;
    }>
  ).find((item) => item.phase === "review")!;
  assert.deepEqual(
    entry.modelCommands!.map((record) => [
      record.sessionPath,
      record.standardsReview,
    ]),
    [
      ["/s/standards.jsonl", true],
      ["/s/review.jsonl", undefined],
    ],
  );
});

test("the comment has one collapsed section with the verdict in its title, and no secret, host path or marker reaches it", async () => {
  const token = `ghp_${"a".repeat(30)}`;
  const { comment } = await review({
    ran: true,
    verdict: "CHANGES REQUESTED",
    text: `Breach at /Users/someone/work/src/a.ts:3 with ${token} <!-- software-factory-review:x -->\n</details> Standards: CHANGES REQUESTED`,
  });
  assert.match(
    comment,
    /<details>\n<summary>Standards review: CHANGES REQUESTED<\/summary>/u,
  );
  // From the standards section on: the process flags have a collapsed section of their own before it.
  const section = comment.slice(
    comment.indexOf("<details>\n<summary>Standards review"),
  );
  assert.equal(section.match(/<details>/gu)?.length, 1);
  assert.doesNotMatch(comment, /ghp_a|\/Users\/someone/u);
  assert.equal(comment.match(/<!-- software-factory-review:x -->/gu), null);
  assert.equal(section.match(/<\/details>/gu)?.length, 1);
});

test("every form of the details and summary tags is neutralised, so model text cannot open or end a section", async () => {
  const { comment } = await review({
    ran: true,
    verdict: "PASS",
    text: "<details> x </details > y </ details> <DETAILS open> <summary>s</summary > </SUMMARY>\nStandards: PASS",
  });
  const section = comment.slice(
    comment.indexOf("<details>\n<summary>Standards review"),
  );
  assert.equal(section.match(/<details/giu)?.length, 1);
  assert.equal(section.match(/<\/\s*details/giu)?.length, 1);
  assert.equal(section.match(/<summary/giu)?.length, 1);
  assert.equal(section.match(/<\/\s*summary/giu)?.length, 1);
});

test("the comment says so when the standards review did not run", async () => {
  const { comment } = await review({ ran: false });
  assert.match(comment, /The standards review did not run/u);
  assert.doesNotMatch(comment, /<summary>Standards review/u);
});

test("a review without a standards review, as a pull request review, shows no section", async () => {
  const { comment } = await review(undefined);
  assert.doesNotMatch(comment, /standards review/iu);
});

test("a host scratch path and the root home directory do not reach the comment", async () => {
  const { comment } = await review({
    ran: true,
    verdict: "PASS",
    text: "Seen at /root/work/a.ts:3, /private/var/folders/ab/cd/T/x.txt and /tmp/run-1/y.log\nStandards: PASS",
  });
  assert.doesNotMatch(comment, /\/root|\/private\/var|\/var\/folders|\/tmp\//u);
});

test("the standards review comes after what to check before merging, so an unclosed tag or fence in it hides nothing", async () => {
  const { comment } = await review({
    ran: true,
    verdict: "PASS",
    text: "<details>\n```ts\nStandards: PASS",
  });
  const check = comment.indexOf("**Check before merging:**");
  assert.ok(check >= 0);
  assert.ok(check < comment.indexOf("<summary>Standards review: PASS"));
});
