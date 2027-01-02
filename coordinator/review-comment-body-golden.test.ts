// The pull request review comment's goldens, which factory_ops reads (coordinator/README.md);
// `UPDATE_GOLDEN=1` rewrites them on purpose.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { normalizeResult } from "./phase-result.ts";
import { prReviewResult, type ListedFinding } from "./pr-review-result.ts";
import { reviewMarker } from "./publication.ts";
import { buildReviewCommentBody } from "./review-comment-body.ts";
import { recordReview } from "./saved-review.ts";

const reviewedHead = "a".repeat(40);
const head = "b".repeat(40);
const files = [{ path: "src/config.ts", added: 3, deleted: 1 }];

// The comment of an Implement run, its review built by the runner's result builder, then read and saved as a run does
// it. A fix with a commit moves the head the review started from.
const reviewComment = (
  review: Pick<Parameters<typeof prReviewResult>[0], "findings" | "fix">,
) => {
  const startedAt = review.fix ? reviewedHead : head;
  const state: Parameters<typeof buildReviewCommentBody>[0]["state"] = {
    currentHead: head,
    reviewedHeads: [{ head: startedAt, resultHead: head }],
    reviewerChanges: [{ head: startedAt, resultHead: head, files }],
    history: [],
    events: [],
    publishedChanges: { head, files },
    sourceAssociation: { repo: "example/project", issue: 12 },
    standardsReview: {
      ran: true,
      verdict: "PASS",
      text: "Standards: PASS",
    },
  };
  const result = normalizeResult("review", {
    ...prReviewResult({
      prose: "The change does what the issue asks.",
      ...review,
    }),
    reviewedHead: startedAt,
  });
  assert.ok(result.result === "reviewed");
  recordReview(state, result, result);
  return buildReviewCommentBody({
    marker: reviewMarker("task-1"),
    state,
    published: { commit: head },
    task: { id: "task-1" },
  });
};

const assertGolden = async (name: string, actual: string) => {
  const golden = new URL(`./fixtures/run-comment/${name}`, import.meta.url);
  if (process.env.UPDATE_GOLDEN) await writeFile(golden, actual);
  assert.equal(actual, await readFile(golden, "utf8"));
};

test("the review comment with a handoff tier matches its golden", async () => {
  await assertGolden(
    "review-comment-handoff-tier.txt",
    reviewComment({ findings: [] }),
  );
});

test("the review comment with items to check before merging matches its golden", async () => {
  const finding = (
    title: string,
    severity: ListedFinding["severity"],
    confirmed = true,
  ): ListedFinding => ({
    axis: "spec",
    title,
    path: "src/config.ts",
    line: 4,
    body: "The loader drops the override.",
    severity,
    confirmed,
  });
  const comment = reviewComment({
    findings: [
      finding("Override is ignored", "required"),
      finding("Override may be read twice", "optional", false),
      finding("Default is repeated", "optional"),
      finding("Loader name is stale", "optional"),
    ],
    // The fix turn numbers the confirmed findings only.
    fix: {
      outcomes: new Map([
        [
          1,
          {
            number: 1,
            status: "unresolved",
            reason: "the fix needs a decision on precedence",
          },
        ],
        [
          2,
          {
            number: 2,
            status: "unresolved",
            reason: "the two defaults differ on purpose",
          },
        ],
        [3, { number: 3, status: "fixed" }],
      ]),
      commits: [head],
    },
  });
  await assertGolden("review-comment-check-before-merging.txt", comment);
});
