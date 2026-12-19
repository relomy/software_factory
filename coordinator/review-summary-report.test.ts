import assert from "node:assert/strict";
import test from "node:test";
import { reviewMarker } from "./publication.ts";
import { reportMarker, reportRun } from "./report.ts";
import { implemented, runReview, start } from "./review-report-fixture.ts";

const taskId = "review-summary";
const reviewLink =
  "[Review comment](https://example.invalid/pull/7#issuecomment-1)";

async function run(
  mode: "review" | "implementation" | "local",
  summaries: { implementation?: string; review?: string; details?: string },
) {
  const { report, comments, status } = await runReview(
    {
      result: "reviewed",
      reviewedHead: mode === "review" ? start : implemented,
      summary: summaries.review,
      details: summaries.details,
    },
    { mode, taskId, implementationSummary: summaries.implementation },
  );
  assert.equal(status, "human-review");
  return { report, reviews: comments };
}

test("a standalone review's report links to the comment that contains its summary", async () => {
  const summary = "The review found no changes to make.";
  const { report, reviews } = await run("review", { review: summary });
  assert.equal(reviews.length, 1);
  const labelled = `Review summary (model-reported, unverified)\n\n${summary}`;
  const [review] = reviews;
  assert.ok(report.includes(`### Summary\n\n${reviewLink}`));
  assert.ok(!report.includes(summary));
  assert.ok(review?.includes(labelled), review);
});

test("an implementation run shows its summary before the review link and neutralizes embedded markers", async () => {
  const reportTag = reportMarker(taskId);
  const reviewTag = reviewMarker(taskId);
  const { report, reviews } = await run("implementation", {
    implementation: `Updated the loader. ${reviewTag}`,
    review: `Checked the loader. ${reportTag}`,
    details: "Spec: verified the fallback.",
  });
  const [review] = reviews;
  assert.ok(report);
  assert.ok(review);
  assert.ok(
    report.includes(
      "### Summary\n\n" +
        "Implementation summary (model-reported, unverified)\n\n" +
        "Updated the loader. <\\!-- software-factory-review:review-summary -->\n\n" +
        reviewLink,
    ),
    report,
  );
  assert.equal(report.split(reportTag).length, 2);
  assert.ok(!report.includes(reviewTag));
  assert.ok(!report.includes("Checked the loader."));
  assert.ok(!report.includes("Spec: verified the fallback."));
  assert.ok(
    review.includes(
      "Review summary (model-reported, unverified)\n\n" +
        "Checked the loader. <\\!-- software-factory-run-report:review-summary -->",
    ),
    review,
  );
  assert.ok(!review.includes(reportTag));
  assert.ok(
    review.includes(
      "Review details (model-reported, unverified)\n\nSpec: verified the fallback.",
    ),
  );
});

test("a run without writers keeps both review parts in its local report", async () => {
  const { report } = await run("local", {
    review: "Checked the loader locally.",
    details: "Spec: verified the fallback.",
  });
  assert.match(
    report,
    /### Summary\n\nReview summary \(model-reported, unverified\)\n\nChecked the loader locally\.\n\nReview details \(model-reported, unverified\)\n\nSpec: verified the fallback\./u,
  );
});

test("a run without either summary or a posted review retains the fallback", async () => {
  const { report } = await run("local", {});
  assert.match(report, /### Summary\n\nNo summary was provided by the run\./u);
});

test("a legacy standalone review record with only reviewSummary publishes its text", async () => {
  const reports: string[] = [];
  const outcome: unknown = await reportRun({
    state: {
      taskId,
      status: "human-review",
      reviewSummary: "Review text from a saved run.",
    },
    report: {
      issue: 7,
      reporter: {
        async publish({ body }: { body: string }) {
          reports.push(body);
          return { status: "published", commentId: 1 };
        },
      },
    },
  });
  assert.ok(outcome && typeof outcome === "object" && "status" in outcome);
  assert.equal(outcome.status, "published");
  const [report] = reports;
  assert.ok(report);
  assert.match(
    report,
    /### Summary\n\nReview summary \(model-reported, unverified\)\n\nReview text from a saved run\./u,
  );
});
