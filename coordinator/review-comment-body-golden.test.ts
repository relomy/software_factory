// The pull request review comment's goldens, which factory_ops reads (coordinator/README.md);
// `UPDATE_GOLDEN=1` rewrites them on purpose.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { reviewMarker } from "./publication.ts";
import { buildReviewCommentBody } from "./review-comment-body.ts";
import type { SavedReviewState } from "./saved-review.ts";

const head = "b".repeat(40);

// The comment of an Implement run that changed `path` and whose review committed nothing.
const reviewComment = (
  path: string,
  review: Pick<
    SavedReviewState,
    "reviewFindings" | "reviewCriteria" | "reviewAuditFlags"
  >,
) =>
  buildReviewCommentBody({
    marker: reviewMarker("task-1"),
    state: {
      currentHead: head,
      reviewedHeads: [{ head, resultHead: head }],
      history: [],
      events: [],
      publishedChanges: { head, files: [{ path, added: 3, deleted: 1 }] },
      sourceAssociation: { repo: "example/project", issue: 12 },
      reviewSummary: "The change does what the issue asks.",
      ...review,
    },
    published: { commit: head },
    task: { id: "task-1" },
  });

const assertGolden = async (name: string, actual: string) => {
  const golden = new URL(`./fixtures/run-comment/${name}`, import.meta.url);
  if (process.env.UPDATE_GOLDEN) await writeFile(golden, actual);
  assert.equal(actual, await readFile(golden, "utf8"));
};

test("the review comment with a handoff tier matches its golden", async () => {
  await assertGolden(
    "review-comment-handoff-tier.txt",
    reviewComment("src/config.ts", {
      reviewFindings: [],
      reviewCriteria: [],
    }),
  );
});

test("the review comment with items to check before merging matches its golden", async () => {
  const finding = {
    axis: "spec",
    path: "src/config.ts",
    line: 4,
    body: "The loader drops the override.",
  } as const;
  // A sensitive path, so this golden has the other tier.
  const comment = reviewComment("AGENTS.md", {
    reviewCriteria: [],
    reviewFindings: [
      {
        ...finding,
        title: "Override is ignored",
        severity: "required",
        disposition: "unresolved",
        reason: "the fix needs a decision on precedence",
      },
      {
        ...finding,
        title: "Default is repeated",
        severity: "optional",
        disposition: "declined",
        reason: "the two defaults differ on purpose",
      },
    ],
    reviewAuditFlags: [
      { kind: "missing", line: "- Flagged: the review returned no audit." },
    ],
  });
  await assertGolden("review-comment-check-before-merging.txt", comment);
});
