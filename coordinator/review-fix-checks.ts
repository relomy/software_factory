// The configured checks on a pull request review's fix commits (ADR 0019), while the review phase is still open: what
// a failed run says of itself (`FixChecksFailure`), what became of the one repair (`FixChecksRecord`), and the one line
// the review comment carries for it. The coordinator runs the checks and builds the failure; the runner decides on the
// repair and records the outcome.
import { describeLimit } from "./check-timeout.ts";
import { codeSpan } from "./markers.ts";
import { plainCommentLine } from "./run-comment.ts";

/** Why a failed run of the checks is, or is not, worth a repair. `introduced`: every failing check passes on the
 * starting commit, so the fix commits broke it. `not-introduced`: some failure is `pre-existing` or `unknown`. */
export type FixChecksFailureKind =
  | "introduced"
  | "not-introduced"
  | "hook-gate"
  | "timeout";

/** A failed run of the checks on the fix commits. `check` and `command` name the first failing check, and `finding` is
 * its finding; `output` is every failing check's finding, which the repair is shown. A timeout and a hook gate failure
 * have no output. */
export interface FixChecksFailure {
  passed: false;
  kind: FixChecksFailureKind;
  check?: string;
  command?: string;
  finding: string;
  output: string;
  // The per-check limit, for a timeout.
  limitMs?: number;
}

export type FixChecksVerdict = { passed: true } | FixChecksFailure;

/** Runs the configured checks (and the hook gate) on a head of the fix commits. */
export type FixChecker = (head: string) => Promise<FixChecksVerdict>;

/** Why no repair ran. */
export type NoRepairReason =
  | "not-introduced"
  | "hook-gate"
  | "timeout"
  | "too-little-time";

/** What became of the checks on the fix commits when they failed: the first failure, the repair (when one ran, its
 * commit and whether the re-check passed), and whether the fix commits were kept. */
export interface FixChecksRecord {
  // The fix head the checks first ran on.
  head: string;
  failure: FixChecksFailure;
  repair:
    | { ran: true; commit?: string; passed: boolean; workflowFiles?: true }
    | { ran: false; why: NoRepairReason };
  kept: boolean;
  // Set when the repair failed and the run kept the fix commits up to `head`: each commit checked on the way back, and
  // the commits dropped above it.
  steppedBack?: {
    head: string;
    dropped: string[];
    checked: Array<{ commit: string; passed: boolean }>;
  };
  // Set when the run stepped back and no commit passed, or a check timed out: each commit checked on the way back, none
  // of them kept.
  checkedBack?: Array<{ commit: string; passed: boolean }>;
}

/** A repair starts only when at least this much of the run remains. */
export const REPAIR_MINIMUM_MS = 5 * 60_000;

// The first error line goes in the public comment, so it is cut and escaped as the comment's other untrusted lines are.
const ERROR_LINE_LIMIT = 200;

/** The line of a failed check's finding that says what failed: the first non-blank line after the last script banner (a
 * line starting with `>`), skipping progress lines that end in `...`. The finding's own first line (`check-01 exited with
 * code 1`) is not part of the output. A match on "error" would find the lint command's banner. It is raw text: the comment
 * line passes it through `plainCommentLine`. */
export function firstErrorLine(finding: string) {
  const output = finding.split("\n").slice(1);
  const banner = output.findLastIndex((line) => line.startsWith(">"));
  return (
    output
      .slice(banner + 1)
      .map((text) => text.trim())
      .find((text) => text !== "" && !text.endsWith("...")) ?? ""
  );
}

const named = (failure: FixChecksFailure) => {
  const name = failure.command ?? failure.check;
  return name === undefined ? "the checks" : codeSpan(name);
};
const withLine = (text: string, failure: FixChecksFailure) => {
  const line = plainCommentLine(
    firstErrorLine(failure.finding),
    ERROR_LINE_LIMIT,
  );
  return line ? `${text} ${line}` : text;
};

/** The one line of the review comment for a run of the checks that failed on the fix commits. */
export function fixChecksNote({
  failure,
  repair,
  kept,
  steppedBack,
}: FixChecksRecord) {
  // A repair that changed a workflow file was dropped for it, whatever the checks said of it.
  const afterRepair =
    repair.ran && repair.workflowFiles
      ? "after one repair, which changed a workflow file the factory cannot push and was dropped"
      : "after one repair";
  if (steppedBack)
    return withLine(
      `Kept the fixes up to ${steppedBack.head.slice(0, 7)} and dropped the later ones: ${named(failure)} still failed ${afterRepair}.`,
      failure,
    );
  if (kept) {
    const commit = repair.ran ? (repair.commit?.slice(0, 7) ?? "") : "";
    return `The fixes first failed ${named(failure)}; the review repaired them in ${commit}.`;
  }
  // A repair whose commit fails the hook gate is the same fault as a fix commit that does: no commit clears it.
  if (failure.kind === "hook-gate")
    return "Fixes discarded: a commit skipped the repository's hooks.";
  if (repair.ran)
    return withLine(
      `Fixes discarded: ${named(failure)} still failed ${afterRepair}.`,
      failure,
    );
  switch (repair.why) {
    case "hook-gate":
      return "Fixes discarded: a commit skipped the repository's hooks.";
    case "timeout":
      return `Fixes discarded: ${named(failure)} ran longer than its ${describeLimit(failure.limitMs ?? 0)} limit.`;
    case "too-little-time":
      return withLine(
        `Fixes discarded: ${named(failure)} failed, with too little run time left for a repair.`,
        failure,
      );
    case "not-introduced":
      return withLine(
        `Fixes discarded: ${named(failure)} failed for a reason not traced to the fixes.`,
        failure,
      );
    default: {
      const unhandled: never = repair.why;
      throw new Error(`Unknown reason for no repair: ${String(unhandled)}`);
    }
  }
}
