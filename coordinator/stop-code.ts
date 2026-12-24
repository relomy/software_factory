// The closed code a thrown error carries when it ends a run, assigned where the error is thrown: never read from the
// message text. The run record maps it to a stop category (`stopCategoryOf` in `run-outcome-read.ts`). An error with no
// code is a fault of the factory.

/** Every closed stop code: the request was refused, GitHub refused the writer (an HTTP 403), a deadline passed (the
 * run's, or a single check's limit), or anything else (`fault`). */
export const STOP_CODE_LIST = [
  "refusal",
  "infra-auth",
  "timeout",
  "fault",
] as const;

/** Why a thrown error ended a run, one of `STOP_CODE_LIST`. */
export type StopCode = (typeof STOP_CODE_LIST)[number];

/** Whether a value read from a saved record is a stop code this code knows. */
export function isStopCode(value: unknown): value is StopCode {
  return (
    typeof value === "string" &&
    (STOP_CODE_LIST as readonly string[]).includes(value)
  );
}

/** The error, carrying the closed code that tells why it ended a run. */
export function withStopCode<Thrown extends Error>(
  error: Thrown,
  code: StopCode,
): Thrown {
  return Object.assign(error, { stopCode: code });
}

// How many `cause` links `stopCodeOf` follows, so a cyclic chain ends.
const CAUSE_DEPTH_LIMIT = 5;

/** The stop code of a thrown value: the one it was thrown with, else the one of its `cause`, else `fault`. */
export function stopCodeOf(error: unknown): StopCode {
  for (
    let current = error, depth = 0;
    current instanceof Error && depth < CAUSE_DEPTH_LIMIT;
    current = current.cause, depth += 1
  ) {
    const code = (current as { stopCode?: unknown }).stopCode;
    if (isStopCode(code)) return code;
  }
  return "fault";
}
