// The implementer's pull request text: an `implemented` result whose title or body fails validation ends `needs-human`
// with the `invalid-pr-text` reason kind before anything is published, and the report never calls it a product
// question. Fake tracker; never GitHub.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import { buildRunReport } from "./report.ts";
import type { RunReportState } from "./report.ts";
import {
  commit,
  environment,
  fakeTracker,
  options,
  prText,
  task,
} from "./final-review-fixture.ts";
import type { TrackerEvent } from "./final-review-fixture.ts";

const { prTitle: _title, ...textWithoutTitle } = prText;
const { prEvidence: _evidence, ...textWithoutEvidence } = prText;
for (const [name, text, error] of [
  [
    "a missing prTitle",
    textWithoutTitle,
    "Result requires a non-empty prTitle",
  ],
  [
    "a missing prEvidence",
    textWithoutEvidence,
    "Result requires a non-empty prEvidence",
  ],
  [
    "a prSummary that is only a closing directive",
    { ...prText, prSummary: "Closes #5" },
    "Result requires a non-empty prSummary after its issue-closing directives were removed",
  ],
] as const)
  test(`an implemented result with ${name} ends invalid-pr-text and the report says so once`, () =>
    environment(async ({ work, stateDirectory }) => {
      const implemented = await commit(work, "two\n");
      const events: TrackerEvent[] = [];
      const runner = {
        async run(phase: string) {
          if (phase === "implementation")
            return { result: "implemented", head: implemented, ...text };
          throw new Error(`Unexpected ${phase} phase`);
        },
      };
      const state = await runTask(
        task,
        runner,
        stateDirectory,
        options(work, fakeTracker(events)),
      );

      assert.equal(state.status, "needs-human");
      assert.equal(state.reasonKind, "invalid-pr-text");
      assert.equal(state.reasonPhase, "implementation");
      assert.equal(state.reason, error);
      assert.equal(state.questions, undefined);
      assert.equal(state.currentHead, implemented);
      assert.deepEqual(events, []);

      const report = buildRunReport(state as RunReportState);
      assert.match(
        report,
        /The pull request title or body the implementation returned was missing or unusable\./u,
      );
      assert.match(report, /No draft pull request was opened\./u);
      assert.doesNotMatch(report, /product question/iu);
      assert.doesNotMatch(report, /reviewer's commit/iu);
      assert.equal(report.split(error).length - 1, 1, report);
    }));

// The report words invalid PR text by the phase the end saved, never by the run's history. A record saved before the
// end named its phase came from a reviewer's commit, the only producer then.
test("the report words invalid PR text by the saved phase, and a record without one as the reviewer's", () => {
  const base = {
    taskId: "pr-text-task",
    status: "needs-human",
    events: [],
    reasonKind: "invalid-pr-text",
    reason: "Result requires a non-empty prTitle",
  };
  const implementationWording =
    /The pull request title or body the implementation returned was missing or unusable\.\nDetail: Result requires a non-empty prTitle\nNo draft pull request was opened\./u;
  const reviewerWording =
    /The reviewer's commit changed the pull request, but the pull request body it returned was missing or unusable\.\nDetail: Result requires a non-empty prTitle\nNothing was published for that commit\./u;
  const head = "3".repeat(40);
  const review = [
    {
      phase: "review",
      status: "completed",
      result: { result: "reviewed", reviewedHead: head },
    },
  ];
  const implementation = [
    {
      phase: "implementation",
      status: "completed",
      result: { result: "implemented", head },
    },
  ];

  const fromImplementation = buildRunReport({
    ...base,
    reasonPhase: "implementation",
    history: review,
  } as RunReportState);
  assert.match(fromImplementation, implementationWording);
  assert.doesNotMatch(fromImplementation, /reviewer's commit/u);

  const fromReview = buildRunReport({
    ...base,
    reasonPhase: "review",
    history: implementation,
  } as RunReportState);
  assert.match(fromReview, reviewerWording);
  assert.doesNotMatch(fromReview, /implementation returned/u);

  const older = buildRunReport({
    ...base,
    history: implementation,
  } as RunReportState);
  assert.match(older, reviewerWording);
  assert.doesNotMatch(older, /implementation returned/u);
});
