// The model-written pull request text fields a fixture runner returns, in the shape the coordinator renders
// (`pull-request-text.ts`): a title and one plain string per template heading. Test-only by its `-fixtures` name.

/** What an implementation returns for its pull request. */
export const prTextFields = {
  prTitle: "feat: update behavior",
  prSummary: "Change\n\n```text\nsave\n```",
  prEvidence: "Before and after",
  prMergeDanger: "Door and scope",
};

/** What a reviewer returns for the body it rewrote. A review owns no title. */
export const reviewPrTextFields = {
  prSummary: "Updated change\n\n```text\nsave\n```",
  prEvidence: "Before and after",
  prMergeDanger: "Door and scope",
};

/** What the coordinator renders from `reviewPrTextFields`, in the body a reviewer's edit publishes. */
export const reviewPrBody =
  "## Summary\n\nUpdated change\n\n```text\nsave\n```\n\n## Evidence\n\nBefore and after\n\n## Merge Danger\n\nDoor and scope\n";

/** What the coordinator renders from `prTextFields`. */
export const prTextBody =
  "## Summary\n\nChange\n\n```text\nsave\n```\n\n## Evidence\n\nBefore and after\n\n## Merge Danger\n\nDoor and scope\n";
