import assert from "node:assert/strict";
import test from "node:test";
import { reviewMarker } from "./publication.ts";
import { reportMarker } from "./report.ts";
import {
  edited,
  prText,
  runReview,
  start,
  summary,
} from "./review-report-fixture.ts";

const details = "Spec: checked the loader's fallback.";
const labelledReview =
  "Review summary (model-reported, unverified)\n\n" +
  summary +
  "\n\nReview details (model-reported, unverified)\n\n" +
  details;

test("the review comment publishes both parts and the report keeps the review summary", async () => {
  const { comments, report, status } = await runReview({
    result: "reviewed",
    summary,
    details,
  });
  assert.equal(status, "human-review");
  assert.equal(comments.length, 1);
  assert.ok(comments[0]?.includes(labelledReview));
  assert.ok(report.includes(summary));
  assert.ok(!report.includes(details));
});

test("a failed ready transition still records the review comment as posted", async () => {
  const { comments, report } = await runReview(
    { result: "reviewed", summary, details },
    { failReady: true }
  );
  assert.ok(comments[0]?.includes(labelledReview));
  assert.ok(report.includes(summary));
  assert.ok(!report.includes(details));
});

test("failed final checks leave both review parts in the report", async () => {
  const { comments, report, status } = await runReview(
    { result: "reviewed", head: edited, ...prText, summary, details },
    { failChecks: true }
  );
  assert.equal(status, "checks-failed");
  assert.equal(comments.length, 1);
  assert.match(comments[0] ?? "", /Final checks did not pass after review/u);
  assert.ok(!comments[0]?.includes(summary));
  assert.ok(!comments[0]?.includes(details));
  assert.ok(report.includes(labelledReview));
});

test("missing pull request text leaves both review parts in the report", async () => {
  const { comments, report, status } = await runReview({
    result: "reviewed",
    head: edited,
    summary,
    details,
  });
  assert.equal(status, "needs-human");
  assert.deepEqual(comments, []);
  assert.ok(report.includes(labelledReview));
});

for (const reviewedHead of [undefined, start]) {
  test(`a reviewer question with ${reviewedHead ? "a" : "no"} reviewed head keeps both review parts`, async () => {
    const { comments, report, status } = await runReview({
      result: "question",
      reviewedHead,
      questions: ["Which loader should change?"],
      summary,
      details,
    });
    assert.equal(status, "needs-human");
    assert.deepEqual(comments, []);
    assert.ok(report.includes(labelledReview));
  });
}

test("details without a summary appear in both comments with factory markers neutralized", async () => {
  const reviewTag = reviewMarker("stopped-review");
  const reportTag = reportMarker("stopped-review");
  const { comments, report, status } = await runReview({
    result: "reviewed",
    details: `${details}\n${reviewTag}\n${reportTag}`,
  });
  assert.equal(status, "human-review");
  const [comment] = comments;
  assert.ok(comment);
  for (const body of [report, comment]) {
    assert.ok(
      body.includes(
        "Review details (model-reported, unverified)\n\n" +
          details +
          "\n<\\!-- software-factory-review:stopped-review -->" +
          "\n<\\!-- software-factory-run-report:stopped-review -->"
      )
    );
    assert.doesNotMatch(body, /No summary was provided/u);
  }
  assert.equal(comment.split(reviewTag).length, 2);
  assert.equal(report.split(reportTag).length, 2);
});
