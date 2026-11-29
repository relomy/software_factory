import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { reviewMarker } from "./publication.mjs";
import { reportMarker, reportRun } from "./report.mjs";
import type { RunTaskOptions } from "./run-task-types.ts";

const start = "1".repeat(40);
const implemented = "3".repeat(40);
const pullRequest = {
  number: 7,
  url: "https://example.invalid/pull/7",
  draft: true,
};
const task = {
  id: "review-summary",
  request: "Update the loader.",
  input: { head: start },
};

async function run(
  mode: "review" | "implementation" | "local",
  summaries: { implementation?: string; review?: string; details?: string }
) {
  const dir = await mkdtemp(join(tmpdir(), "factory-review-summary-"));
  const reports: string[] = [];
  const reviews: string[] = [];
  let remote: string | null = mode === "review" ? start : null;
  const publication = {
    git: {
      async remoteBranchSha() {
        return remote;
      },
      async retainCommit() {
        assert.fail("The fixture has no independent run repository");
      },
      async publishBranch({
        branch,
        commit,
      }: {
        branch: string;
        commit: string;
      }) {
        remote = commit;
        return { branch, commit };
      },
    },
    tracker: {
      async findPullRequest() {
        return null;
      },
      async createDraftPullRequest() {
        return pullRequest;
      },
      async postReviewComment({ body }: { body: string }) {
        reviews.push(body);
        return { id: 1 };
      },
      async markReady() {
        return { ...pullRequest, draft: false };
      },
    },
  };
  const options: RunTaskOptions = {
    coordinatorIdentity: {
      commit: "a".repeat(40),
      dirty: false,
      dirtyDigest: null,
    },
    ...(mode !== "local" && { publication }),
    ...(mode === "review" && {
      reviewPullRequest: {
        ...pullRequest,
        title: "feat: update loader",
        body: "Original",
        branch: "factory/original",
        head: start,
        comparison: { targetBranch: "main" },
      },
    }),
    report:
      mode === "local"
        ? { local: true }
        : {
            issue: pullRequest.number,
            reporter: {
              async publish({ body }: { body: string }) {
                reports.push(body);
                return { status: "published", commentId: 2 };
              },
            },
          },
  };
  try {
    const state = await runTask(
      task,
      {
        async run(phase) {
          if (phase === "checks") return { result: "passed" };
          if (phase === "implementation") {
            return {
              result: "implemented",
              head: implemented,
              prTitle: "feat: update loader",
              prBody:
                "## Summary\nChange\n## Evidence\nChecked\n## Merge Danger\nNone",
              summary: summaries.implementation,
            };
          }
          assert.equal(phase, "review");
          return {
            result: "reviewed",
            reviewedHead: mode === "review" ? start : implemented,
            summary: summaries.review,
            details: summaries.details,
          };
        },
      },
      dir,
      options
    );
    assert.ok(state && typeof state === "object" && "status" in state);
    assert.equal(state.status, "human-review");
    return { reports, reviews, state };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a standalone review appears in the ended-run report and review comment", async () => {
  const summary = "The review found no changes to make.";
  const { reports, reviews } = await run("review", { review: summary });
  assert.equal(reports.length, 1);
  assert.equal(reviews.length, 1);
  const labelled = `Review summary (model-reported, unverified)\n\n${summary}`;
  const [report] = reports;
  const [review] = reviews;
  assert.ok(report?.includes(`### Summary\n\n${labelled}`), report);
  assert.ok(review?.includes(labelled), review);
});

test("an implementation run reports both summaries in order and neutralizes embedded markers", async () => {
  const reportTag = reportMarker(task.id);
  const reviewTag = reviewMarker(task.id);
  const { reports, reviews } = await run("implementation", {
    implementation: `Updated the loader. ${reviewTag}`,
    review: `Checked the loader. ${reportTag}`,
    details: "Spec: verified the fallback.",
  });
  const [report] = reports;
  const [review] = reviews;
  assert.ok(report);
  assert.ok(review);
  assert.ok(
    report.includes(
      "### Summary\n\n" +
        "Implementation summary (model-reported, unverified)\n\n" +
        "Updated the loader. <\\!-- software-factory-review:review-summary -->\n\n" +
        "Review summary (model-reported, unverified)\n\n" +
        "Checked the loader. <\\!-- software-factory-run-report:review-summary -->"
    ),
    report
  );
  assert.equal(report.split(reportTag).length, 2);
  assert.ok(!report.includes(reviewTag));
  assert.ok(!report.includes("Spec: verified the fallback."));
  assert.ok(
    review.includes(
      "Review summary (model-reported, unverified)\n\n" +
        "Checked the loader. <\\!-- software-factory-run-report:review-summary -->"
    ),
    review
  );
  assert.ok(!review.includes(reportTag));
  assert.ok(
    review.includes(
      "Review details (model-reported, unverified)\n\nSpec: verified the fallback."
    )
  );
});

test("a run without writers keeps both review parts in its local report", async () => {
  const { reports, reviews, state } = await run("local", {
    review: "Checked the loader locally.",
    details: "Spec: verified the fallback.",
  });
  assert.deepEqual(reports, []);
  assert.deepEqual(reviews, []);
  assert.ok("report" in state);
  const { report } = state;
  assert.ok(report && typeof report === "object" && "status" in report);
  assert.equal(report.status, "not-published");
  assert.ok("body" in report && typeof report.body === "string");
  assert.match(
    report.body,
    /### Summary\n\nReview summary \(model-reported, unverified\)\n\nChecked the loader locally\.\n\nReview details \(model-reported, unverified\)\n\nSpec: verified the fallback\./u
  );
});

test("a run without either summary retains the fallback", async () => {
  const { reports } = await run("review", {});
  const [report] = reports;
  assert.ok(report);
  assert.match(report, /### Summary\n\nNo summary was provided by the run\./u);
});

test("a legacy standalone review record with only reviewSummary publishes its text", async () => {
  const reports: string[] = [];
  const outcome: unknown = await reportRun({
    state: {
      taskId: task.id,
      status: "human-review",
      reviewSummary: "Review text from a saved run.",
    },
    report: {
      issue: pullRequest.number,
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
    /### Summary\n\nReview summary \(model-reported, unverified\)\n\nReview text from a saved run\./u
  );
});
