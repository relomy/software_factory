import assert from "node:assert/strict";
import test from "node:test";
import {
  edited,
  implemented,
  runReview,
  start,
  summary,
} from "./review-report-fixture.ts";

const question = "Which fallback should the loader use?";

test("a local question with a reviewed head preserves the checked head and reports the review", async () => {
  const details = "Spec: the fallback requirements conflict.";
  const { report, status, state } = await runReview(
    {
      result: "question",
      reviewedHead: implemented,
      head: edited,
      questions: [question],
      summary,
      details,
    },
    { mode: "local" },
  );
  assert.equal(status, "needs-human");
  assert.ok(state && typeof state === "object");
  assert.ok("currentHead" in state && "reviewedHeads" in state);
  assert.equal(state.currentHead, implemented);
  assert.deepEqual(state.reviewedHeads, [{ head: implemented }]);
  assert.ok(report.includes(summary), report);
  assert.ok(report.includes(details), report);
  assert.ok(report.includes(question), report);
  assert.ok(
    report.includes(`Reviewer commit ${edited} was not pushed.`),
    report,
  );
});

for (const reviewedHead of [undefined, start]) {
  test(`a reviewer question ${reviewedHead ? "with" : "without"} reviewedHead keeps its summary and questions`, async () => {
    const { report, status, comments } = await runReview({
      result: "question",
      questions: [question],
      head: edited,
      summary,
      ...(reviewedHead ? { reviewedHead } : {}),
    });
    assert.equal(status, "needs-human");
    assert.deepEqual(comments, []);
    assert.ok(report.includes(summary), report);
    assert.ok(report.includes(question), report);
    assert.ok(
      report.includes(`Reviewer commit ${edited} was not pushed.`),
      report,
    );
  });
}

test("a reviewer question without review text still asks its questions", async () => {
  const { report, status, comments } = await runReview({
    result: "question",
    questions: [question],
  });
  assert.equal(status, "needs-human");
  assert.deepEqual(comments, []);
  assert.ok(report.includes(question), report);
  assert.match(report, /No summary was provided by the run\./u);
});
