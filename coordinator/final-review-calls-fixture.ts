// Reads the fake tracker's recorded calls of the final-review tests: the arguments of the call at an index, once it is
// checked to be that call. Not a test file.
import assert from "node:assert/strict";
import type { TrackerEvent } from "./final-review-fixture.ts";

/** The arguments of the review comment the tracker recorded at `index`. */
export function commentAt(events: readonly TrackerEvent[], index: number) {
  const event = events[index];
  assert.ok(
    Array.isArray(event) && event[0] === "comment",
    `call ${index} is a review comment`,
  );
  return event[1];
}

/** The arguments of the pull request edit the tracker recorded at `index`. */
export function editAt(events: readonly TrackerEvent[], index: number) {
  const event = events[index];
  assert.ok(
    Array.isArray(event) && event[0] === "edit",
    `call ${index} is a pull request edit`,
  );
  return event[1];
}
