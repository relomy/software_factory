// Shared fixture of the tests that walk every status a saved record can hold: the one list of them, checked against
// `SavedStatus`. Not a test file.
import type { EndStatus, SavedStatus } from "./run-outcome-read.ts";

/** Every status a saved record can hold, in the order the tests report them. */
export const SAVED_STATUSES = [
  "running",
  "published",
  "human-review",
  "needs-human",
  "checks-failed",
  "failed",
  "triage",
  "readiness-complete",
] as const satisfies readonly SavedStatus[];

/** True only while `SAVED_STATUSES` names every `SavedStatus`: a new status fails typecheck here until it is listed. A
 * test asserts it so the check is read. */
export const listsEverySavedStatus: [
  Exclude<SavedStatus, (typeof SAVED_STATUSES)[number]>,
] extends [never]
  ? true
  : false = true;

/** The saved statuses that are End statuses: every one but a run that has not ended or was published. */
export const END_STATUSES: readonly EndStatus[] = SAVED_STATUSES.filter(
  (status): status is EndStatus =>
    status !== "running" && status !== "published"
);

/** A status this code does not know. */
export const UNRECOGNIZED_STATUS = "not-a-status";

/** Every saved status and one this code does not know. */
export const SAVED_AND_UNRECOGNIZED_STATUSES: readonly string[] = [
  ...SAVED_STATUSES,
  UNRECOGNIZED_STATUS,
];
