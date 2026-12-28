// The implement run's review fix prompt runs the configured checks once after the last fix, not before each commit
// (#1452). The pull request review's fix prompts keep them before each commit (ADR 0019).
import assert from "node:assert/strict";
import test from "node:test";
import { prReviewFollowUp } from "./prompts.ts";

const values = { confirmedFindings: "1. x", checks: ["npm run check"] };

test("the implement review fix prompt runs only focused tests before each commit", async () => {
  const text = await prReviewFollowUp("implement-review-fix", values);
  assert.match(
    text,
    /Before each commit, run only the tests for what that fix touched, with hooks enabled\. A fix with no relevant tests, such as a comment, needs none\./u,
  );
  assert.doesNotMatch(
    text,
    /Before each commit, run the tests for what you touched, then these configured checks/u,
  );
});

test("the implement review fix prompt runs the configured checks once after the last fix and the proof re-run", async () => {
  const text = await prReviewFollowUp("implement-review-fix", values);
  assert.match(
    text,
    /After your last fix, and after re-running the proof commands, run all the configured checks once:\n- npm run check/u,
  );
  assert.ok(
    text.indexOf("run again any proof command") <
      text.indexOf("run all the configured checks once"),
  );
  assert.match(text, /A turn that made no commit does not run the checks\./u);
});

test("the implement review fix prompt says what to do when a check fails", async () => {
  const text = await prReviewFollowUp("implement-review-fix", values);
  assert.match(
    text,
    /fix the cause in a new commit; never amend or rewrite an earlier one/u,
  );
  assert.match(text, /re-run only the command that failed/u);
  assert.match(text, /run all the configured checks again/u);
  assert.match(
    text,
    /If you cannot make them pass within that limit, revert the fix that broke them with a new commit, run the configured checks again, and leave that finding unresolved, with the reason/u,
  );
  assert.match(
    text,
    /If no fix caused the failure, undo nothing: the coordinator's final checks decide\./u,
  );
});

test("the implement review fix prompt allows two repair attempts in the whole turn", async () => {
  const text = await prReviewFollowUp("implement-review-fix", values);
  assert.match(
    text,
    /A repair attempt is one repair commit and its check runs; this whole turn gets at most two\./u,
  );
});

test("the implement review fix prompt re-runs the quoted proofs after a later repair or revert", async () => {
  const text = await prReviewFollowUp("implement-review-fix", values);
  assert.match(
    text,
    /Once the checks pass, or only a failure no fix caused is left, run the quoted proof commands again if you committed a repair or a revert since they last ran, and treat a changed or failing result as above\./u,
  );
  assert.match(
    text,
    /After a revert for a failing proof, run all the configured checks again, under the same rules\./u,
  );
});

test("the implement review fix prompt keeps hooks enabled, one commit per fix and no push", async () => {
  const text = await prReviewFollowUp("implement-review-fix", values);
  assert.match(text, /Commit each fix on its own/u);
  assert.match(text, /Commit with the hooks enabled\. Do not push\./u);
});

for (const name of ["pr-review-fix", "pr-review-fix-description"] as const)
  test(`the ${name} prompt keeps the configured checks before each commit`, async () => {
    const text = await prReviewFollowUp(name, values);
    assert.match(
      text,
      /Before each commit, run the tests for what you touched, then these configured checks/u,
    );
    assert.doesNotMatch(text, /run all the configured checks once/u);
  });
