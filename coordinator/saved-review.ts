// The saved review's one home: the run-state fields a review's result is kept in, the write that records them, the
// clear a review retry makes and the read every report goes through. The field names are the on-disk saved-run format;
// a record saved before a field existed reads it as its default.

import type { AuditFlag, ReviewAudit } from "./review-audit.ts";
import type {
  ReviewCriterion,
  ReviewFinding,
  ReviewFindingSet,
  ScreenshotEvidence,
} from "./review-findings.ts";
import {
  reviewGateOf,
  savedReviewGate,
  type ReviewGate,
} from "./review-gate.ts";

/** The run-state fields a review's result is kept in. */
export interface SavedReviewState {
  reviewSummary?: string | null;
  reviewDetails?: string | null;
  reviewFindings?: ReviewFinding[] | null;
  reviewCriteria?: ReviewCriterion[] | null;
  reviewGate?: ReviewGate | null;
  reviewAudit?: ReviewAudit | null;
  reviewAuditFlags?: AuditFlag[] | null;
  // Set for a pull request review (ADR 0019): findings only, and the fixes it made are listed beside them.
  reviewPrReview?: boolean;
  // The evidence rung the reviewer reported for its screenshots; read back unvalidated, as saved state.
  reviewScreenshotEvidence?: ScreenshotEvidence | null;
}

/** Records a review's narrative, and for a `reviewed` result its structured part with the counts the gate is tuned on
 * (zero when it has none). */
export function recordReview(
  state: SavedReviewState,
  { summary, details }: { summary?: string; details?: string },
  reviewed?: ReviewFindingSet,
  repairs?: number,
) {
  state.reviewSummary = summary ?? null;
  state.reviewDetails = details ?? null;
  if (!reviewed) return;
  state.reviewFindings = [...(reviewed.findings ?? [])];
  state.reviewCriteria = [...(reviewed.criteria ?? [])];
  state.reviewGate = reviewGateOf(reviewed, repairs);
  if (reviewed.prReview) state.reviewPrReview = true;
  if (reviewed.audit) state.reviewAudit = reviewed.audit;
  if (reviewed.screenshotEvidence)
    state.reviewScreenshotEvidence = reviewed.screenshotEvidence;
  state.reviewAuditFlags = [...(reviewed.auditFlags ?? [])];
}

/** Removes the review's saved result, as a review retry starts from none. */
export function clearReview(state: SavedReviewState) {
  delete state.reviewSummary;
  delete state.reviewDetails;
  delete state.reviewFindings;
  delete state.reviewCriteria;
  delete state.reviewGate;
  delete state.reviewAudit;
  delete state.reviewAuditFlags;
  delete state.reviewPrReview;
  delete state.reviewScreenshotEvidence;
}

/** What a saved review holds, with a field an old record lacks read as its default. `saved` tells a review that
 * returned a structured result (even an empty one) from one that did not. */
export function readReview(state: SavedReviewState) {
  const gate = savedReviewGate(state.reviewGate);
  return {
    summary: state.reviewSummary ?? null,
    details: state.reviewDetails ?? null,
    saved: Boolean(state.reviewFindings || state.reviewCriteria),
    findings: state.reviewFindings ?? [],
    criteria: state.reviewCriteria ?? [],
    auditFlags: state.reviewAuditFlags ?? [],
    testFileCheck: gate?.testFileCheck,
    prReview: state.reviewPrReview === true,
    screenshotEvidence: state.reviewScreenshotEvidence ?? undefined,
    gate,
  };
}
