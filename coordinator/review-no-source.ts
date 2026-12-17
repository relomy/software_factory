// What a review says when its pull request has no source issue: no saved association and no closing reference in the body.
export const NO_SOURCE_ISSUE_NOTICE =
  "No source issue was found for this pull request, so no acceptance criteria were checked.";

// The same fact in a run comment's checks line.
export const NO_SOURCE_ISSUE_SUMMARY =
  "No source issue was found; no acceptance criteria were checked";

// What a review says when the pull request body's closing reference names an issue it cannot use as the spec.
export const unusableSourceNotice = (issue: number, reason: string) =>
  `The referenced issue #${issue} could not be used as the source issue: ${reason}. ${NO_SOURCE_ISSUE_NOTICE}`;

/** The state of a review run with no source issue: it reviewed a pull request and saved no association. */
export const reviewHadNoSource = (state: {
  pullRequestReview?: unknown;
  sourceAssociation?: unknown;
}) => Boolean(state.pullRequestReview) && !state.sourceAssociation;
