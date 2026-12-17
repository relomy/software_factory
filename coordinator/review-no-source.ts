// What a review says when its pull request has no source issue: no saved association and no closing reference in the body.
export const NO_SOURCE_ISSUE_NOTICE =
  "No source issue was found for this pull request, so no acceptance criteria were checked.";

/** The state of a review run with no source issue: it reviewed a pull request and saved no association. */
export const reviewHadNoSource = (state: {
  pullRequestReview?: unknown;
  sourceAssociation?: unknown;
}) => Boolean(state.pullRequestReview) && !state.sourceAssociation;
