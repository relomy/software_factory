// The review comment's own line, above the reviewer's text, when the pull request had no source issue.
import assert from "node:assert/strict";
import test from "node:test";
import { buildReviewCommentBody } from "./review-comment-body.ts";

const body = (state: Record<string, unknown>) =>
  buildReviewCommentBody({
    marker: "<!-- m -->",
    state: {
      pullRequestReview: {
        targetBranch: "main",
        mergeBase: "a",
        head: "b",
      },
      ...state,
    } as never,
    published: { commit: "b" },
    task: { id: "t" },
  });

test("a review comment says plainly, above the review, that no source issue was found and no criteria were checked", () => {
  const text = body({ reviewSummary: "Looks fine." });
  assert.match(
    text,
    /^<!-- m -->\n\n\*\*No source issue was found for this pull request, so no acceptance criteria were checked\.\*\*\n\nFinal review/u,
  );
});

test("a review comment of a pull request with a source issue carries no such line", () => {
  assert.doesNotMatch(
    body({ sourceAssociation: { repo: "o/r", issue: 12 } }),
    /No source issue/u,
  );
});
