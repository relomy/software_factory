// Shared fixture of the tests that walk every status a saved record can hold, from the run outcome's one list of them.
// Not a test file.
import { SAVED_STATUSES } from "./run-outcome-read.ts";
import type { EndStatus } from "./run-outcome-read.ts";

/** The saved statuses that are End statuses: every one but a run that has not ended or was published. */
export const END_STATUSES: readonly EndStatus[] = SAVED_STATUSES.filter(
  (status): status is EndStatus =>
    status !== "running" && status !== "published",
);

/** A status this code does not know. */
export const UNRECOGNIZED_STATUS = "not-a-status";

/** Every saved status and one this code does not know. */
export const SAVED_AND_UNRECOGNIZED_STATUSES: readonly string[] = [
  ...SAVED_STATUSES,
  UNRECOGNIZED_STATUS,
];
