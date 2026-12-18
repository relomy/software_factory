// A `sandbox` row the audit does not prove holds the pull request as a draft on the real run path, and a proven one
// releases it (#1214): the hold decision reads the criteria the coordinator assessed, not the ones the reviewer sent.
import assert from "node:assert/strict";
import test from "node:test";
import type { ReviewAudit } from "./review-audit.ts";
import type { ReviewCriterion } from "./review-findings.ts";
import { implemented, runReview, summary } from "./review-report-fixture.ts";

const command = "npm run ci";
const sandboxRow = {
  criterion: "CI passes on the host",
  evidence: "unverified",
  location: "none",
  reason: "could not run the host's CI",
  barrier: "sandbox",
  command,
};
const auditWith = (
  couldNotRun: { command: string; error: string }[],
): ReviewAudit => ({
  commandsRun: [],
  red: [],
  claims: [],
  risks: [],
  defects: [],
  couldNotRun,
});

// The criterion the run saved, as the report and a resume read it back.
function savedCriterion(saved: unknown): ReviewCriterion {
  assert.ok(saved && typeof saved === "object" && "reviewCriteria" in saved);
  const [criterion] = saved.reviewCriteria as ReviewCriterion[];
  assert.ok(criterion);
  return criterion;
}

for (const mode of ["review", "implementation", "local"] as const) {
  const reply = (audit: ReviewAudit) => ({
    result: "reviewed" as const,
    ...(mode === "local" ? { reviewedHead: implemented } : {}),
    summary,
    criteria: [sandboxRow],
    audit,
  });

  test(`${mode}: an unproven sandbox row ends needs-human, the pull request stays a draft and the saved criterion is partial`, async () => {
    const { status, readied, comments, saved, state } = await runReview(
      reply(auditWith([{ command, error: "Not run in this review" }])),
      { mode },
    );
    assert.equal(status, "needs-human");
    assert.equal(readied, 0);
    if (mode === "local") {
      assert.ok(state && typeof state === "object" && "reasonKind" in state);
      assert.equal(state.reasonKind, "unresolved-findings");
      return;
    }
    assert.match(comments[0] ?? "", /stays a draft/u);
    assert.equal(savedCriterion(saved).evidence, "partial");
    assert.equal(savedCriterion(saved).proven, undefined);
    assert.ok(saved && typeof saved === "object" && "reviewGate" in saved);
    assert.equal((saved.reviewGate as { held: boolean }).held, true);
  });

  test(`${mode}: a proven sandbox row ends human-review and the pull request is marked ready`, async () => {
    const { status, readied, comments, saved } = await runReview(
      reply(auditWith([{ command, error: "EACCES: permission denied" }])),
      { mode },
    );
    assert.equal(status, "human-review");
    if (mode === "local") return;
    assert.equal(readied, 1);
    assert.doesNotMatch(comments[0] ?? "", /stays a draft/u);
    assert.match(
      comments[0] ?? "",
      /Could not verify \(sandbox\): CI passes on the host/u,
    );
    assert.equal(savedCriterion(saved).evidence, "unverified");
    assert.equal(savedCriterion(saved).proven, true);
  });
}

test("a resumed run assesses the new review afresh: the first run's proven mark is not inherited", async () => {
  const { status, readied, saved } = await runReview(
    {
      result: "reviewed",
      reviewedHead: implemented,
      summary,
      criteria: [sandboxRow],
      audit: auditWith([{ command, error: "EACCES: permission denied" }]),
    },
    {
      mode: "implementation",
      failReady: true,
      resume: {
        result: "reviewed",
        reviewedHead: implemented,
        summary,
        criteria: [sandboxRow],
        audit: auditWith([{ command, error: "Not run in this review" }]),
      },
    },
  );
  assert.equal(status, "needs-human");
  // Only the first run's failed attempt: the resumed run held the pull request and never marked it ready.
  assert.equal(readied, 1);
  assert.equal(savedCriterion(saved).evidence, "partial");
  assert.equal(savedCriterion(saved).proven, undefined);
});
