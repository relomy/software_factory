// The retake after a review's fix turn: when a fix commit changed what the page is built from, the reviewer takes the
// screenshots again at the head and says whether each fixed problem is gone. A problem still visible gets one more fix
// and one more retake, and is unresolved after that. A retake that cannot finish never fails the review: the fix stands,
// and the review comment says it was not checked visually. Used by `coordinator/sandcastle-runner/review-findings-turns.ts`.
import { readAgentResult } from "./agent-result-reading.ts";
import {
  PR_REVIEW_FIX,
  fixOutcomes,
  isDescriptionFix,
  numberedFindingsText,
  type FixReport,
  type ListedFinding,
} from "./pr-review-result.ts";
import { prReviewFollowUp } from "./prompts.ts";
import type { PhaseContext, VisualRecheck } from "./run-task-types.ts";

// What the turns read of the runner and of a model turn; the runner's own types satisfy these structurally.
interface WorktreeRunner {
  readHead: () => Promise<string>;
}
interface FixSession {
  stdout: string;
  resume?: unknown;
}
type CaptureRead = (
  turn: FixSession,
  read: ReturnType<typeof readAgentResult>,
) => Promise<unknown>;

/** A retake must not start with less than this long before the run's deadline. */
export const RETAKE_MINIMUM_MS = 10 * 60_000;

type Outcomes = ReturnType<typeof fixOutcomes>;
type Fixed = Extract<FixReport, { outcomes: Map<number, unknown> }>;

interface Retaking {
  recheck: VisualRecheck;
  confirmed: readonly ListedFinding[];
  findings: readonly ListedFinding[];
  deadlineAt: number | undefined;
  signal: AbortSignal | undefined;
  shape: { architectureReview?: boolean };
  recordDiscard: PhaseContext["recordReviewDiscard"];
  capture?: CaptureRead;
  retake: (prompt: string) => Promise<FixSession>;
  // Puts the worktree back as it was at `beforeHead`; what it discarded, or nothing.
  discard: (
    beforeHead: string,
  ) => Promise<{ commits: string[]; files: string[] } | undefined>;
}

// The numbers, among `numbers`, that the retake says are still visible, or undefined when no verdict came: the retake
// failed, left something behind, gave no usable reply, or did not answer for each number, or its screenshots are not
// the complete set.
async function stillVisibleAfterRetake(
  runner: WorktreeRunner,
  numbers: readonly number[],
  retaking: Retaking,
): Promise<number[] | undefined> {
  const { recheck, deadlineAt, signal } = retaking;
  if (deadlineAt !== undefined && deadlineAt - Date.now() < RETAKE_MINIMUM_MS)
    return undefined;
  const opened = await attempt(signal, async () => ({
    ...(await recheck.open()),
    beforeHead: await runner.readHead(),
  }));
  if (!opened) return undefined;
  const { directory, names, beforeHead } = opened;
  let outcomes: Outcomes | undefined;
  try {
    const session = await retaking.retake(
      await prReviewFollowUp("pr-review-retake", {
        confirmedFindings: numberedFindingsText(retaking.findings, numbers),
        values: {
          screenshotDirectory: directory,
          screenshotNames: names.map((name) => `- \`${name}\``).join("\n"),
        },
      }),
    );
    const read = readAgentResult(session.stdout, PR_REVIEW_FIX, retaking.shape);
    await retaking.capture?.(session, read);
    if (read.kind === "valid")
      outcomes = fixOutcomes(
        read.output as Record<string, unknown>,
        retaking.confirmed.length,
      );
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  // The retake changes nothing: what it left is discarded, and screenshots taken at another head are not a set.
  const discarded = await retaking.discard(beforeHead);
  if (discarded) {
    await retaking.recordDiscard?.({ ...discarded, after: "retake" });
    return undefined;
  }
  if (!outcomes || numbers.some((number) => !outcomes.has(number)))
    return undefined;
  if (!(await attempt(signal, () => recheck.close()))) return undefined;
  return numbers.filter((number) => outcomes.get(number)!.status !== "fixed");
}

// What `run` gives, or undefined when it fails: a retake that cannot finish never fails the review. The run's own abort
// still ends the phase.
async function attempt<Value>(
  signal: AbortSignal | undefined,
  run: () => Promise<Value>,
): Promise<Value | undefined> {
  try {
    return await run();
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

const unresolved = (number: number, reason: string) =>
  ({ number, status: "unresolved", reason }) as const;

// The first fix's outcomes, each fixed one with the commit it is credited to. The second fix's report is merged into
// them, so what the first left open (which commit, whose description) is settled here.
function firstSettled(first: Fixed, confirmed: readonly ListedFinding[]) {
  const outcomes = new Map(first.outcomes);
  // Once commits were dropped, an outcome that names no commit must stay unresolved, so it is not given the last kept one.
  const lastCommit = first.dropped?.length ? undefined : first.commits.at(-1);
  for (const [number, outcome] of outcomes) {
    if (outcome.status !== "fixed" || outcome.commit) continue;
    const finding = confirmed[number - 1];
    const described = finding && isDescriptionFix(finding, outcome);
    // A finding settled by the first fix's description is credited to no commit.
    if (described && first.descriptionFailure)
      outcomes.set(number, unresolved(number, first.descriptionFailure));
    else if (lastCommit && !(described && first.description))
      outcomes.set(number, { ...outcome, commit: lastCommit });
  }
  return outcomes;
}

// The first fix's report, with the problems the retake found still visible given the second fix's outcome, or the
// second retake's.
function merged(
  first: Fixed,
  second: FixReport,
  {
    confirmed,
    still,
    stillAgain,
  }: {
    confirmed: readonly ListedFinding[];
    still: readonly number[];
    stillAgain: readonly number[] | undefined;
  },
): FixReport {
  const outcomes = firstSettled(first, confirmed);
  // The second fix's last commit stands in only when it dropped nothing.
  const secondCommit =
    "failure" in second || second.dropped?.length
      ? undefined
      : second.commits.at(-1);
  // Why a finding the second fix reports fixed, with no commit to credit, is not fixed.
  const noCommit =
    "failure" in second
      ? undefined
      : second.dropped?.length
        ? (second.droppedReason ?? "Its fix commit was dropped.")
        : second.descriptionFailure;
  for (const [index, number] of still.entries()) {
    if ("failure" in second) {
      outcomes.set(
        number,
        unresolved(number, `Still visible after the fix. ${second.failure}`),
      );
      continue;
    }
    const outcome = second.outcomes.get(index + 1);
    if (!outcome)
      outcomes.set(
        number,
        unresolved(
          number,
          "Still visible after the fix, and the second fix turn did not report on it.",
        ),
      );
    else if (second.discarded)
      outcomes.set(number, unresolved(number, second.discarded));
    else if (outcome.status !== "fixed")
      outcomes.set(
        number,
        unresolved(number, outcome.reason ?? "Still visible after the fix."),
      );
    else if (stillAgain?.includes(number))
      outcomes.set(
        number,
        unresolved(
          number,
          "Still visible in the second retake, after a second fix.",
        ),
      );
    else if (!outcome.commit && !secondCommit && noCommit)
      outcomes.set(number, unresolved(number, noCommit));
    else
      outcomes.set(number, {
        ...outcome,
        number,
        commit: outcome.commit ?? secondCommit,
      });
  }
  const after = "failure" in second ? undefined : second;
  const description = after?.description ?? first.description;
  return {
    ...first,
    outcomes,
    commits: [...first.commits, ...(after?.commits ?? [])],
    ...(after?.dropped ? { dropped: after.dropped } : {}),
    ...(after?.droppedReason ? { droppedReason: after.droppedReason } : {}),
    // The second fix's text builds on the first's (the prompt says so); the first's stays when the second gives none.
    description,
    descriptionFailure: description
      ? undefined
      : (after?.descriptionFailure ?? first.descriptionFailure),
  };
}

/** After the fix turn and its checks: retakes the screenshots when the fix commits changed a UI path, and settles what
 * the retake shows (see the file header). `fixAgain` runs the one more fix on the findings still visible, from `beforeHead`,
 * with the same checks as the first. Returns the fix's report, with the findings still visible after the second
 * retake unresolved. */
export async function recheckFix(
  runner: WorktreeRunner,
  retaking: Retaking & {
    fix: FixReport;
    fixAgain: (
      found: readonly ListedFinding[],
      beforeHead: string,
    ) => Promise<FixReport>;
  },
): Promise<FixReport> {
  const { fix, recheck, confirmed } = retaking;
  if ("failure" in fix || fix.commits.length === 0) return fix;
  const owed = await attempt(retaking.signal, () => recheck.owed(false));
  if (owed === undefined) {
    recheck.unchecked();
    return fix;
  }
  if (!owed) return fix;
  const fixed = [...fix.outcomes.values()]
    .filter(({ status }) => status === "fixed")
    .map(({ number }) => number);
  if (fixed.length === 0) return fix;
  const still = await stillVisibleAfterRetake(runner, fixed, retaking);
  if (!still) {
    recheck.unchecked();
    return fix;
  }
  if (still.length === 0) return fix;
  const found = still.map((number) => confirmed[number - 1]!);
  const { deadlineAt } = retaking;
  const second: FixReport =
    deadlineAt !== undefined && deadlineAt - Date.now() < RETAKE_MINIMUM_MS
      ? { failure: "Too little time was left for a second fix." }
      : await retaking.fixAgain(found, await runner.readHead());
  let stillAgain: number[] | undefined = [];
  if (!("failure" in second) && second.commits.length > 0) {
    const again = await attempt(retaking.signal, () => recheck.owed(true));
    // Under their original numbers: the retake's prompt and answers use the numbers of the first fix.
    if (again === undefined) stillAgain = undefined;
    else if (again)
      stillAgain = await stillVisibleAfterRetake(runner, still, retaking);
    if (!stillAgain) recheck.unchecked();
  }
  return merged(fix, second, { confirmed, still, stillAgain });
}
