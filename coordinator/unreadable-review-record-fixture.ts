// Typed views of the saved run the unreadable-review tests read: the fields the engine's saved-run parser leaves
// `unknown` are read here through the shape parsers, so a wrong shape throws. Not a test file.
import assert from "node:assert/strict";
import type { SavedRun } from "./saved-run-validation.ts";
import { fields, list, text } from "./shape-parsers.ts";

// The saved run's review history entry, with the invalid result it keeps read through the shape parsers.
export function reviewEntry(saved: SavedRun) {
  const entry = saved.history.find((item) => item.phase === "review");
  assert.ok(entry, "the saved run has a review history entry");
  const recorded = fields(entry, "the review history entry");
  const invalidResult = fields(recorded.invalidResult, "invalidResult");
  return {
    status: entry.status,
    modelWork: recorded.modelWork,
    invalidResult: {
      error: invalidResult.error,
      blocks: list(invalidResult.blocks, "invalidResult.blocks", text),
    },
  };
}

// The saved run's unreadable-review record and the record of its comment.
export function unreadableReview(saved: SavedRun) {
  const review = fields(saved.unreadableReview, "unreadableReview");
  return {
    error: review.error,
    comment: fields(review.comment, "unreadableReview.comment"),
  };
}
