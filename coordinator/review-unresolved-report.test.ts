// A review that leaves a required finding unresolved or a criterion unmet ends `needs-human` (`unresolved-findings`)
// in every mode a review runs in, and its ended-run report lists what is left. The pull request stays a draft: the
// review comment is posted, but nothing is marked ready.
import assert from "node:assert/strict";
import test from "node:test";
import { implemented, runReview, summary } from "./review-report-fixture.ts";

const unresolved = {
  axis: "spec",
  title: "Duplicate request posts twice",
  path: "src/post.ts",
  line: 12,
  body: "Two identical requests create two comments.",
  severity: "required",
  disposition: "unresolved",
  reason: "The dedup key needs a decision",
};
const missing = {
  criterion: "A repeated request posts nothing",
  evidence: "missing",
  location: "none",
  reason: "No test or code handles repeats",
};

for (const mode of ["review", "implementation", "local"] as const)
  test(`${mode}: an unresolved finding and an unmet criterion end needs-human and are listed in the report`, async () => {
    const { report, status, comments, state } = await runReview(
      {
        result: "reviewed",
        ...(mode === "local" ? { reviewedHead: implemented } : {}),
        summary,
        findings: [unresolved],
        criteria: [missing],
      },
      { mode },
    );
    assert.equal(status, "needs-human");
    assert.ok(state && typeof state === "object" && "reasonKind" in state);
    assert.equal(state.reasonKind, "unresolved-findings");
    assert.match(report, /pull request stayed a draft/u);
    assert.match(report, /Duplicate request posts twice \(src\/post\.ts:12\)/u);
    assert.match(report, /A repeated request posts nothing/u);
    assert.match(report, /Required findings unresolved: 1;.*held: yes/u);
    if (mode !== "local")
      assert.ok(
        comments.every((comment) => !/marked ready/u.test(comment)),
        "no ready claim",
      );
  });

test("a ready pull request's comment lists Could not verify lines before the declined and deferred lines", async () => {
  const { comments, status } = await runReview({
    result: "reviewed",
    summary,
    findings: [
      {
        axis: "spec",
        title: "Rename helper",
        path: "src/a.ts",
        line: 3,
        body: "A clearer name exists.",
        severity: "optional",
        disposition: "declined",
        reason: "Not worth the churn",
      },
    ],
    criteria: [
      {
        criterion: "Runs on a person's machine",
        evidence: "unverified",
        location: "none",
        reason: "only after merge",
        barrier: "human-step",
        command: null,
      },
      {
        criterion: "Handles repeats",
        evidence: "inferred",
        location: "src/a.ts",
        reason: "only reachable through the live service",
      },
    ],
  });
  assert.notEqual(status, "needs-human");
  const comment = comments.join("\n");
  const verify = comment.indexOf(
    "- Could not verify (human-step): Runs on a person's machine: only after merge",
  );
  assert.ok(verify >= 0, "a Could not verify line");
  assert.ok(verify < comment.indexOf("- Declined"));
  assert.ok(verify < comment.indexOf("- Deferred (inferred)"));
});
