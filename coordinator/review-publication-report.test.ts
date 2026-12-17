import assert from "node:assert/strict";
import test from "node:test";
import {
  edited,
  prText,
  runReview,
  start,
  summary,
} from "./review-report-fixture.ts";

test("a review rejected by the source Git guard keeps both review parts in the report", async () => {
  const details = "Spec: checked the fallback path.";
  const failure = Object.assign(new Error("Source Git changed"), {
    sourceGitChanges: ["refs/tags/planted: created"],
    modelWork: { summary, details },
  });
  const { report, comments, pushes } = await runReview(
    { result: "reviewed" },
    { failure },
  );
  assert.match(report, /## Factory run stopped-review: failed/u);
  assert.ok(report.includes(summary), report);
  assert.ok(report.includes(details), report);
  assert.deepEqual(comments, []);
  assert.deepEqual(pushes, []);
});

test("a publication preflight error leaves the unpushed reviewer commit in the report", async () => {
  const { report, comments, pushes } = await runReview(
    {
      result: "reviewed",
      reviewedHead: start,
      head: edited,
      ...prText,
      summary,
    },
    { failPreflight: true },
  );
  assert.match(report, /## Factory run stopped-review: failed/u);
  assert.ok(
    report.includes(`Reviewer commit ${edited} was not pushed.`),
    report,
  );
  assert.deepEqual(comments, []);
  assert.deepEqual(pushes, []);
});

test("failed final checks report the review summary and unpushed commit outside the notice", async () => {
  const { report, status, comments, pushes } = await runReview(
    {
      result: "reviewed",
      reviewedHead: start,
      head: edited,
      ...prText,
      summary,
    },
    { failChecks: true },
  );
  assert.equal(status, "checks-failed");
  assert.deepEqual(pushes, []);
  assert.ok(report.includes(summary), report);
  assert.ok(
    report.includes(`Reviewer commit ${edited} was not pushed.`),
    report,
  );
  assert.equal(comments.length, 1);
  assert.match(comments[0] ?? "", /Final checks did not pass after review/u);
  assert.ok(!comments[0]?.includes(summary));
});

test("unusable review PR text leaves the summary and unpushed commit in the report", async () => {
  const { report, status, comments, pushes } = await runReview({
    result: "reviewed",
    reviewedHead: start,
    head: edited,
    prSummary: "Only one of the three fields.\n\n```text\nsave\n```",
    summary,
  });
  assert.equal(status, "failed");
  assert.deepEqual(pushes, []);
  assert.deepEqual(comments, []);
  assert.ok(report.includes(summary), report);
  assert.ok(
    report.includes(`Reviewer commit ${edited} was not pushed.`),
    report,
  );
});

for (const [step, failure] of [
  ["after the push", { failUpdate: true }],
  ["with an uncertain push outcome", { failPush: true }],
] as const) {
  test(`a review stopped ${step} reports the summary without a push claim`, async () => {
    const { report, comments, pushes } = await runReview(
      {
        result: "reviewed",
        reviewedHead: start,
        head: edited,
        ...prText,
        summary,
      },
      failure,
    );
    assert.match(report, /## Factory run stopped-review: failed/u);
    assert.deepEqual(pushes, [edited]);
    assert.deepEqual(comments, []);
    assert.ok(report.includes(summary), report);
    assert.doesNotMatch(report, /(?:was not pushed|was pushed)/u);
  });
}
