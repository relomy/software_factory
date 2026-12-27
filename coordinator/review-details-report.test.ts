import assert from "node:assert/strict";
import test from "node:test";
import { reviewMarker } from "./publication.ts";
import { buildRunReport, reportMarker } from "./report.ts";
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
const reviewLink =
  /\[Review comment\]\(https:\/\/example\.invalid\/pull\/7#issuecomment-1\)/u;

test("the report links to the posted review comment in place of both review parts", async () => {
  const { comments, report, status } = await runReview({
    result: "reviewed",
    summary,
    details,
  });
  assert.equal(status, "human-review");
  assert.equal(comments.length, 1);
  assert.match(comments[0]!, /the factory's checks passed on that commit\./u);
  assert.ok(comments[0]?.includes(labelledReview));
  assert.match(report, reviewLink);
  assert.ok(!report.includes(summary));
  assert.ok(!report.includes(details));
});

test("a failed ready transition still records the review comment as posted", async () => {
  const { comments, report } = await runReview(
    { result: "reviewed", summary, details },
    { failReady: true },
  );
  assert.ok(comments[0]?.includes(labelledReview));
  assert.match(report, reviewLink);
  assert.ok(!report.includes(summary));
  assert.ok(!report.includes(details));
});

test("failed final checks leave both review parts in the report", async () => {
  const { comments, report, status } = await runReview(
    { result: "reviewed", head: edited, ...prText, summary, details },
    { failChecks: true },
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
  assert.equal(status, "failed");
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

for (const mode of ["review", "local"] as const) {
  test(`${mode}: a reviewed result without a reviewed head fails and publishes nothing`, async () => {
    await assert.rejects(
      runReview(
        { result: "reviewed", reviewedHead: undefined, summary },
        { mode },
      ),
      /reviewed head must be a full 40- or 64-character lowercase Git object id/u,
    );
  });

  test(`${mode}: a blocked result without a reviewed head still stops for a human`, async () => {
    const { status } = await runReview(
      { result: "blocked", blocker: "Could not verify.", summary },
      { mode },
    );
    assert.equal(status, "needs-human");
  });
}

test("details without a summary appear in the linked comment with factory markers neutralized", async () => {
  const reviewTag = reviewMarker("stopped-review");
  const reportTag = reportMarker("stopped-review");
  const { comments, report, status } = await runReview({
    result: "reviewed",
    details: `${details}\n${reviewTag}\n${reportTag}`,
  });
  assert.equal(status, "human-review");
  const [comment] = comments;
  assert.ok(comment);
  assert.match(report, reviewLink);
  assert.doesNotMatch(report, /Review details \(model-reported/u);
  assert.ok(
    comment.includes(
      "Review details (model-reported, unverified)\n\n" +
        details +
        "\n<\\!-- software-factory-review:stopped-review -->" +
        "\n<\\!-- software-factory-run-report:stopped-review -->",
    ),
  );
  assert.equal(comment.split(reviewTag).length, 2);
  assert.equal(report.split(reportTag).length, 2);
});

test("a saved report keeps both review parts when the posted comment address is unknown", () => {
  const report = buildRunReport({
    taskId: "saved-review",
    status: "human-review",
    reviewSummary: summary,
    reviewDetails: details,
    reviewCommentPosted: true,
  });
  assert.ok(report.includes(labelledReview));
  assert.doesNotMatch(report, /\[Review comment\]/u);
});

test("a saved run can link to a confirmed review comment using its saved PR and comment ID", () => {
  const report = buildRunReport({
    taskId: "saved-review",
    status: "human-review",
    reviewSummary: summary,
    reviewDetails: details,
    reviewCommentPosted: true,
    review: { commentId: 1 },
    publication: { pullRequest: { url: "https://example.invalid/pull/7" } },
  });
  assert.match(report, reviewLink);
  assert.ok(!report.includes(summary));
  assert.ok(!report.includes(details));
});
