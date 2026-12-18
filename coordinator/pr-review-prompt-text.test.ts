// Which review prompt a run gets (ADR 0019): `--review-pr` gets the one-page `pr-review.md`, whose four review steps are
// pinned here; the review inside an implement run keeps `review.md`.
import assert from "node:assert/strict";
import test from "node:test";
import { readAgentResult } from "./agent-result-reading.ts";
import { PR_REVIEW_FIX, PR_REVIEW_LIST } from "./pr-review-result.ts";
import { buildPhasePrompt, prReviewFollowUp } from "./prompts.ts";

const task = {
  id: "t",
  title: "T",
  request: "Do the thing",
  input: { head: "1".repeat(40) },
};
const context = {
  startingCommit: "2".repeat(40),
  reviewBase: "3".repeat(40),
  currentHead: "4".repeat(40),
  pullRequest: { title: "feat: x", body: "Body text" },
};

test("--review-pr renders pr-review.md and the implement run's review renders review.md", async () => {
  const pr = await buildPhasePrompt("review", task, {
    ...context,
    prReview: true,
  });
  const implement = await buildPhasePrompt("review", task, context);
  assert.match(pr.promptFile, /prompts\/pr-review\.md$/u);
  assert.match(implement.promptFile, /prompts\/review\.md$/u);
  assert.equal(pr.arguments.baseCommit, context.reviewBase);
  assert.equal(pr.arguments.currentPrBody, "Body text");
  assert.equal(pr.arguments.browserValidation, "");
});

test("the four steps of the review are pinned", async () => {
  const { template } = await buildPhasePrompt("review", task, {
    ...context,
    prReview: true,
  });
  assert.ok(
    template.includes(
      [
        "1. Read the diff, then the code around it: who calls it, what it calls, and who reads the values it changes.",
        "2. Before running anything, write down the ways this change could do harm or fail to do what the issue asks. Think about cases the issue and the tests do not mention: timing, failures partway through, unusual input, and other callers.",
        "3. Try to make each one happen. Trace the real path from start to finish, or write a small throwaway test. The pull request's own tests passing does not settle it: they only cover what the author thought of.",
        "4. Check that the change does everything the issue asks, and nothing it does not.",
      ].join("\n"),
    ),
  );
  assert.doesNotMatch(template, /factory-result|criteria|audit|prSummary/u);
});

test("the list prompt asks for nothing new and the fix prompt names the confirmed findings", async () => {
  const list = await prReviewFollowUp("pr-review-list");
  assert.match(
    list,
    /Add nothing new: run no commands and do no further review/u,
  );
  assert.doesNotMatch(list, /\bfix|commit|push/iu);
  // The review cannot change the description, so a problem only there never holds the pull request (#1247).
  assert.match(
    list,
    /only in the pull request's title or description is always `optional`/u,
  );
  const fix = await prReviewFollowUp(
    "pr-review-fix",
    "1. [required, spec] T (a.ts:1)",
  );
  assert.match(
    fix,
    /^Now fix the confirmed findings listed below on this branch\.\n\n1\. \[required, spec\] T/u,
  );
  assert.match(fix, /Do not push\./u);
  // A finding about the description stays for the owner: the fix turn cannot edit it (#1247).
  assert.match(
    fix,
    /Leave a finding unresolved when [^.]*only in the pull request's title or description, which you cannot edit/u,
  );
});

test("the result example in each follow-up prompt is accepted by the reader", async () => {
  const examples = await Promise.all([
    prReviewFollowUp("pr-review-list", "1. x"),
    prReviewFollowUp("pr-review-fix", "1. x"),
  ]);
  const turns = [PR_REVIEW_LIST, PR_REVIEW_FIX];
  for (const [index, text] of examples.entries()) {
    const example = /<factory-result>.*<\/factory-result>/u.exec(text)?.[0];
    assert.ok(example, `follow-up ${index} carries an example`);
    assert.equal(readAgentResult(example, turns[index]!).kind, "valid");
  }
});

test("the list turn lists only what asks for a change or for a check by the owner", async () => {
  const list = await prReviewFollowUp("pr-review-list");
  assert.match(
    list,
    /List only what asks for a change, or for a check by the owner; leave out anything your review said needs no change/u,
  );
});
