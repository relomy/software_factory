import assert from "node:assert/strict";
import test from "node:test";
import {
  edited,
  implemented,
  prText,
  runReview,
} from "./review-report-fixture.ts";

const first = {
  result: "reviewed",
  reviewedHead: implemented,
  summary: "First review summary",
  details: "First review details",
} as const;

for (const result of ["question", "reviewed"] as const) {
  test(`a resumed review that returns ${result} reports its own unpublished details`, async () => {
    const details = "Retry review details";
    const { report, comments, status } = await runReview(first, {
      mode: "implementation",
      failReady: true,
      resume: {
        result,
        reviewedHead: implemented,
        summary: "Retry review summary",
        details,
        ...(result === "question" ? { questions: ["Which branch?"] } : {}),
      },
    });
    assert.equal(
      status,
      result === "question" ? "needs-human" : "human-review",
    );
    assert.match(report, /Retry review summary/u);
    assert.ok(report.includes(details), report);
    assert.doesNotMatch(report, /First review/u);
    assert.equal(comments.length, 1);
    assert.match(comments[0] ?? "", /First review details/u);
    assert.doesNotMatch(comments[0] ?? "", /Retry review/u);
  });
}

test("an unreadable resumed review clears the previous narrative", async () => {
  const { report } = await runReview(first, {
    mode: "implementation",
    failReady: true,
    resume: new Error("Review runner returned no readable text"),
  });
  assert.doesNotMatch(report, /First review/u);
});

test("resuming failed final checks clears the unpushed claim before uncertain publication", async () => {
  const { firstReport, report, pushes, saved } = await runReview(
    { ...first, head: edited, ...prText },
    { mode: "implementation", failChecks: true, resume: "push-error" },
  );
  assert.ok(firstReport?.includes(`Reviewer commit ${edited} was not pushed.`));
  assert.deepEqual(pushes, [implemented, edited]);
  assert.match(report, /publication requires operator attention/u);
  assert.doesNotMatch(report, /was not pushed/u);
  assert.ok(saved && typeof saved === "object");
  assert.ok("error" in saved);
  assert.equal(saved.error, "Push outcome could not be confirmed");
  assert.ok(!("unpushedReviewCommit" in saved));
});
