// What a pull request review's turns leave in the task worktree, and what the coordinator does about it (ADR 0019): the
// first three turns and the retake after a fix change nothing, so whatever they leave is discarded, and the fix turn's
// commits are kept only when it ends cleanly. Private to `coordinator/sandcastle-runner/agent-turns.ts`.

import { readAgentResult } from "../agent-result-reading.ts";
import {
  PR_REVIEW_FIX,
  PR_REVIEW_SETTLE,
  confirmedFindingsText,
  descriptionFieldsOf,
  fixOutcomes,
  settleFindings,
  settleOutcomes,
  suspicionsOf,
  suspicionsText,
  type DescriptionFields,
  type FixReport,
  type ListedFinding,
} from "../pr-review-result.ts";
import { descriptionCorrectionPrompt, prReviewFollowUp } from "../prompts.ts";
import { pullRequestTextProblem } from "../pull-request-text.ts";
import { workflowPaths } from "../workflow-files-need-human.ts";
import type { PhaseContext } from "../run-task-types.ts";
import {
  REPAIR_MINIMUM_MS,
  type FixChecker,
  type FixChecksFailure,
  type FixChecksRecord,
  type NoRepairReason,
} from "../review-fix-checks.ts";

// The runner members these functions read; the runner class satisfies this structurally. The git reads go through the
// runner, because the browser review runner routes them through its own `exec`.
export interface WorktreeRunner {
  readHead: () => Promise<string>;
  readWorkingTreeStatus: () => Promise<string>;
  exec: (command: string) => Promise<{ stdout: string }>;
}

const SHA = /^[0-9a-f]{7,64}$/u;

// A `from` or `to` that is not a commit id is refused before it reaches a shell.
function assertCommitRange(from: string, to: string) {
  if (!SHA.test(from) || !SHA.test(to))
    throw new Error("The task worktree's head is not a commit id");
}

// The commits after `from`, oldest first.
async function commitsSince(runner: WorktreeRunner, from: string, to: string) {
  assertCommitRange(from, to);
  return (await runner.exec(`git rev-list --reverse ${from}..${to}`)).stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

// Whether any commit in `from..to` adds, changes or deletes a workflow file, even one a later commit reverts: the push
// carries every commit. `-z` ends each path with a NUL and leaves it unquoted (git-log, `--name-only` and `-z`); without
// it git C-quotes a path with a non-ASCII character, which would slip past the path test. The publisher lists the same
// way (publication/git-publisher.ts).
async function changesWorkflowFiles(
  runner: WorktreeRunner,
  from: string,
  to: string,
) {
  assertCommitRange(from, to);
  const { stdout } = await runner.exec(
    `git log --diff-merges=separate --name-only --no-renames -z --format= ${from}..${to}`,
  );
  return workflowPaths(stdout.split("\0")).length > 0;
}

/** What the worktree holds beyond `beforeHead`: the commits made, the files changed or left untracked, and whether the
 * head still follows it. */
export async function leftBehind(runner: WorktreeRunner, beforeHead: string) {
  const [head, status] = await Promise.all([
    runner.readHead(),
    runner.readWorkingTreeStatus(),
  ]);
  const moved = head !== beforeHead;
  return {
    moved,
    // A head that lacks a reviewed commit: one was amended or rebased away, or an older commit is checked out.
    rewritten:
      moved && (await commitsSince(runner, head, beforeHead)).length > 0,
    commits: moved ? await commitsSince(runner, beforeHead, head) : [],
    files: status
      .split("\n")
      .filter(Boolean)
      .map((line) => line.slice(3)),
  };
}

/** Puts the worktree back as it was at `beforeHead`: no commit, no change, no untracked file. Returns what it
 * discarded, or undefined when there was nothing. A failure to discard fails the phase. */
export async function discardLeftBehind(
  runner: WorktreeRunner,
  beforeHead: string,
) {
  const left = await leftBehind(runner, beforeHead);
  if (!left.moved && left.files.length === 0) return undefined;
  await runner.exec(`git reset --hard ${beforeHead}`);
  await runner.exec("git clean -fd");
  return { commits: left.commits, files: left.files };
}

/** Saves the evidence of one turn and how its reply was read, so the saved record says whether the read came from the
 * `report` envelope or a `<factory-result>` block (`source`, ADR 0019). */
export type CaptureRead = (
  turn: FixSession,
  // Absent for a turn whose reply is ignored: the repair.
  read?: ReturnType<typeof readAgentResult>,
) => Promise<unknown>;

/** The settle turn must not start with less than this long before the run's deadline. */
export const SETTLE_MINIMUM_MS = 10 * 60_000;

/** The settle turn (ADR 0019): `send` resumes the review's session with the suspicions, and each gets one answer. A
 * crash, an unusable reply or too little time leaves every suspicion as it was, with no retry. Whatever the turn left
 * in the worktree is discarded. The run's own abort ends the phase. Returns the findings; the caller's `send` keeps the session
 * the fix turn resumes. */
export async function runSettleTurn(
  runner: WorktreeRunner,
  {
    from,
    findings,
    beforeHead,
    signal,
    shape,
    deadlineAt,
    send,
    recordDiscard,
    capture,
  }: {
    from: FixSession;
    findings: readonly ListedFinding[];
    beforeHead: string;
    signal: AbortSignal | undefined;
    shape: { architectureReview?: boolean };
    deadlineAt: number | undefined;
    send: (prompt: string) => Promise<FixSession>;
    recordDiscard: PhaseContext["recordReviewDiscard"];
    capture?: CaptureRead;
  },
): Promise<{ findings: readonly ListedFinding[] }> {
  const suspicions = suspicionsOf(findings);
  if (
    suspicions.length === 0 ||
    typeof from.resume !== "function" ||
    (deadlineAt !== undefined && deadlineAt - Date.now() < SETTLE_MINIMUM_MS)
  )
    return { findings };
  let settled: ReturnType<typeof settleFindings> | undefined;
  try {
    const session = await send(
      await prReviewFollowUp("pr-review-settle", {
        suspicions: suspicionsText(findings),
      }),
    );
    const read = readAgentResult(session.stdout, PR_REVIEW_SETTLE, shape);
    await capture?.(session, read);
    if (read.kind === "valid")
      settled = settleFindings(
        findings,
        settleOutcomes(
          read.output as Record<string, unknown>,
          suspicions.length,
        ),
      );
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  const discarded = await discardLeftBehind(runner, beforeHead);
  if (discarded) await recordDiscard?.({ ...discarded, after: "settle" });
  return { findings: settled ?? findings };
}

// The coordinator's checks on the fix commits, and what the runner records of them (the phase context's members).
type FixChecking = Pick<
  PhaseContext,
  "checkFixes" | "recordFixChecks" | "deadlineAt"
>;

// What the fix turn needs of a model turn: its reply, and whether the session can be resumed for it.
interface FixSession {
  stdout: string;
  resume?: unknown;
}

// What a fix turn may give besides its outcomes: the pull request text, all three sections or none (the implement run's,
// ADR 0021, and a pull request review's of text that is still the factory's own, ADR 0019). A reply that breaks the text rules gets one correction in the same session; when that is no better, the old
// description stays and the report says so.
async function describedBy(
  output: Record<string, unknown>,
  {
    send,
    signal,
    shape,
    capture,
  }: {
    send: (prompt: string, name: "description") => Promise<FixSession>;
    signal: AbortSignal | undefined;
    shape: { architectureReview?: boolean };
    capture?: CaptureRead;
  },
): Promise<{
  description?: DescriptionFields;
  descriptionFailure?: string;
}> {
  const usable = (fields: Record<string, unknown>) =>
    pullRequestTextProblem(
      "review",
      { result: "reviewed", ...fields },
      { required: false, committed: false },
    );
  const given = descriptionFieldsOf(output);
  if (!given) return {};
  const problem = usable(given);
  if (problem === undefined) return { description: given as never };
  try {
    const again = await send(
      descriptionCorrectionPrompt(problem),
      "description",
    );
    const read = readAgentResult(again.stdout, PR_REVIEW_FIX, shape);
    await capture?.(again, read);
    const next =
      read.kind === "valid"
        ? descriptionFieldsOf(read.output as Record<string, unknown>)
        : undefined;
    if (next && usable(next) === undefined)
      return { description: next as never };
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  return {
    descriptionFailure:
      "The corrected pull request description could not be used, so the old one stays.",
  };
}

type PromptValues = Record<string, string | null | undefined>;

// The fix prompt and its arguments: the implement run's, a pull request review's that offers the description, or the plain one.
function fixPromptFor(
  implement: PromptValues | undefined,
  describable: PromptValues | undefined,
) {
  if (implement)
    return { name: "implement-review-fix" as const, values: implement };
  return describable
    ? { name: "pr-review-fix-description" as const, values: describable }
    : { name: "pr-review-fix" as const, values: undefined };
}

/** The names a resumed turn after the list is logged under: the settle turn, the fix turn, its repair, the correction of
 * the description it gave and the retake of the screenshots after it (#1310). */
export type ReviewTurnName =
  | "settle"
  | "fix"
  | "repair"
  | "description"
  | "retake";
type FixTurnName = Exclude<ReviewTurnName, "settle" | "retake">;

/** The fix turn (ADR 0019): `send` resumes the review's session with the fix prompt. Its commits are kept only when it
 * ends cleanly, with a usable reply that fixes something, and no uncommitted change; otherwise everything it left is
 * discarded, the description correction with them, and the report says why. The run's own abort ends the phase. With
 * `implement` (ADR 0021) the prompt is the implement run's, and the reply may correct the pull request description. With
 * `describable` the prompt is the pull request review's own that offers the same three fields: the text is still the
 * factory's own, and `describable.prTemplate` is the template they follow. */
export async function runFixTurn(
  runner: WorktreeRunner,
  {
    from,
    findings,
    confirmed,
    beforeHead,
    signal,
    shape,
    send,
    recordDiscard,
    checking,
    checks,
    implement,
    describable,
    capture,
  }: {
    from: FixSession;
    findings: readonly ListedFinding[];
    confirmed: readonly ListedFinding[];
    beforeHead: string;
    signal: AbortSignal | undefined;
    shape: { architectureReview?: boolean };
    // `fix` resumes the review's session; `repair` and `description` the fix turn's own.
    send: (prompt: string, name: FixTurnName) => Promise<FixSession>;
    recordDiscard: PhaseContext["recordReviewDiscard"];
    // Absent when the run has no checks to run on the fix commits.
    checking?: FixChecking;
    checks?: readonly string[];
    // The implement run's review: its own fix prompt, filled with these arguments.
    implement?: Record<string, string | null | undefined>;
    describable?: Record<string, string | null | undefined>;
    capture?: CaptureRead;
  },
): Promise<FixReport> {
  const fixPrompt = fixPromptFor(implement, describable);
  let failure: string | undefined;
  let outcomes: ReturnType<typeof fixOutcomes> | undefined;
  let described: Awaited<ReturnType<typeof describedBy>> = {};
  if (typeof from.resume !== "function")
    failure = "The review's session could not be resumed to fix it.";
  else {
    try {
      const fixed = await send(
        await prReviewFollowUp(fixPrompt.name, {
          confirmedFindings: confirmedFindingsText(findings),
          checks,
          values: fixPrompt.values,
        }),
        "fix",
      );
      const read = readAgentResult(fixed.stdout, PR_REVIEW_FIX, shape);
      await capture?.(fixed, read);
      if (read.kind === "valid") {
        const output = read.output as Record<string, unknown>;
        outcomes = fixOutcomes(output, confirmed.length);
        if (implement || describable)
          described = await describedBy(output, {
            send,
            signal,
            shape,
            capture,
          });
      } else failure = "The fix turn's reply could not be used.";
    } catch (error) {
      if (signal?.aborted) throw error;
      failure = "The fix turn failed.";
    }
  }
  const left = await leftBehind(runner, beforeHead);
  const anyFixed = [...(outcomes?.values() ?? [])].some(
    (outcome) => outcome.status === "fixed",
  );
  if (!failure && left.files.length > 0)
    failure = "The fix turn left uncommitted changes.";
  // Publication refuses such a head, which would end the run with the review unposted.
  if (!failure && left.rewritten)
    failure = "The fix turn rewrote the reviewed commits.";
  // A finding fixed by correcting the description alone has no commit.
  if (
    !failure &&
    anyFixed &&
    left.commits.length === 0 &&
    !described.description &&
    !described.descriptionFailure
  )
    failure = "The fix turn made no commit.";
  if (failure || !anyFixed) {
    const discarded = await discardLeftBehind(runner, beforeHead);
    if (discarded) await recordDiscard?.({ ...discarded, after: "fix" });
  }
  if (failure) return { failure: `${failure} Its changes were discarded.` };
  let commits = anyFixed ? left.commits : [];
  if (
    commits.length > 0 &&
    (await changesWorkflowFiles(runner, beforeHead, await runner.readHead()))
  ) {
    const discarded = await discardLeftBehind(runner, beforeHead);
    if (discarded) await recordDiscard?.({ ...discarded, after: "fix" });
    return {
      outcomes: outcomes!,
      commits: [],
      discarded:
        "The fix changes a workflow file, which the factory cannot push. Its changes were discarded.",
    };
  }
  const checkFixes = checking?.checkFixes;
  if (checking && checkFixes && commits.length > 0) {
    const checked = await checkFixCommits(runner, {
      checking,
      checkFixes,
      send,
      signal,
      beforeHead,
      capture,
    });
    if (!checked.kept) {
      const discarded = await discardLeftBehind(runner, beforeHead);
      if (discarded) await recordDiscard?.({ ...discarded, after: "checks" });
      return {
        outcomes: outcomes!,
        commits: [],
        discarded:
          "The fix commits failed the configured checks. Its changes were discarded.",
      };
    }
    commits = [...commits, ...checked.repairCommits];
    if (checked.steppedBack && checked.keptCommits) {
      const kept = checked.steppedBack.head;
      commits = checked.keptCommits;
      await runner.exec(`git reset --hard ${kept}`);
      await runner.exec("git clean -fd");
      return {
        outcomes: outcomes!,
        commits,
        dropped: checked.steppedBack.dropped,
        droppedReason:
          "Its fix commit was dropped: the configured checks still failed after one repair, and it comes after the last commit that passes.",
      };
    }
  }
  return {
    outcomes: outcomes!,
    commits,
    ...(anyFixed ? described : {}),
  };
}

// Why no repair is asked for a failed run of the checks, or undefined when one is.
function noRepairReason(
  failure: FixChecksFailure,
  deadlineAt: number | undefined,
): NoRepairReason | undefined {
  if (failure.kind !== "introduced") return failure.kind;
  return deadlineAt !== undefined && deadlineAt - Date.now() < REPAIR_MINIMUM_MS
    ? "too-little-time"
    : undefined;
}

// The checks on the fix commits, with at most one repair when the fix commits broke them and time remains. The repair
// resumes the fix turn's own session, follows the fix turn's cleanliness rules, and has its reply ignored: the checks
// alone judge its commit. Returns whether the commits are kept, and the repair's.
async function checkFixCommits(
  runner: WorktreeRunner,
  {
    checking,
    checkFixes,
    send,
    signal,
    beforeHead,
    capture,
  }: {
    beforeHead: string;
    checking: FixChecking;
    checkFixes: FixChecker;
    send: (prompt: string, name: "repair") => Promise<FixSession>;
    signal: AbortSignal | undefined;
    capture?: CaptureRead;
  },
): Promise<{
  kept: boolean;
  repairCommits: string[];
  steppedBack?: NonNullable<FixChecksRecord["steppedBack"]>;
  // The commits above the reviewed one up to the kept head, when the run stepped back.
  keptCommits?: string[];
}> {
  const fixHead = await runner.readHead();
  const verdict = await checkFixes(fixHead);
  if (verdict.passed) return { kept: true, repairCommits: [] };
  const record = (
    repair: FixChecksRecord["repair"],
    kept: boolean,
    failure = verdict,
    walk: Pick<FixChecksRecord, "steppedBack" | "checkedBack"> = {},
  ) =>
    checking.recordFixChecks?.({
      head: fixHead,
      failure,
      repair,
      kept,
      ...walk,
    });
  const why = noRepairReason(verdict, checking.deadlineAt);
  if (why) {
    await record({ ran: false, why }, false);
    return { kept: false, repairCommits: [] };
  }
  let sent = true;
  try {
    const repaired = await send(
      await prReviewFollowUp("pr-review-repair", { findings: verdict.output }),
      "repair",
    );
    await capture?.(repaired);
  } catch (error) {
    if (signal?.aborted) throw error;
    sent = false;
  }
  const left = await leftBehind(runner, fixHead);
  const tidy =
    sent &&
    left.files.length === 0 &&
    !left.rewritten &&
    left.commits.length > 0;
  const workflowFiles =
    tidy &&
    (await changesWorkflowFiles(runner, fixHead, await runner.readHead()));
  const clean = tidy && !workflowFiles;
  const againHead = clean ? await runner.readHead() : undefined;
  const again = againHead ? await checkFixes(againHead) : undefined;
  const passed = again?.passed === true;
  const remaining = again && !again.passed ? again : verdict;
  // A repair dropped for a workflow file names no commit: it is not kept, and the note says why.
  const repair = workflowFiles
    ? { ran: true as const, passed, workflowFiles: true as const }
    : { ran: true as const, commit: left.commits.at(-1), passed };
  if (!passed && remaining.kind === "introduced") {
    // A repair with no head to check leaves nothing to keep: the walk starts from the fix turn's own commits.
    if (!againHead) await discardLeftBehind(runner, fixHead);
    const failedHead = againHead ?? fixHead;
    const stepped = await stepBack(runner, {
      checkFixes,
      skip: [fixHead, failedHead],
      from: failedHead,
      beforeHead,
    });
    if (stepped.record) {
      await record(repair, true, remaining, { steppedBack: stepped.record });
      return {
        kept: true,
        repairCommits: [],
        steppedBack: stepped.record,
        keptCommits: stepped.kept,
      };
    }
    // Nothing is kept, but the checks the walk ran are still recorded.
    await record(
      repair,
      false,
      remaining,
      stepped.checked.length > 0 ? { checkedBack: stepped.checked } : {},
    );
    return { kept: false, repairCommits: [] };
  }
  // A repair that failed the re-check is recorded with the failure that remains, not the first one.
  await record(repair, passed, remaining);
  return { kept: passed, repairCommits: passed ? left.commits : [] };
}

// The repair failed: the commits before the last head that failed the checks, newest first, each checked as the first check
// was, with no model turn. The first that passes is the new head; a commit already checked is not checked again. A check
// that times out ends the walk with nothing kept; the checks it ran are returned either way. The checks run in
// sequence: each verdict decides the next step.
async function stepBack(
  runner: WorktreeRunner,
  {
    checkFixes,
    skip,
    from,
    beforeHead,
  }: {
    checkFixes: FixChecker;
    skip: string[];
    from: string;
    beforeHead: string;
  },
) {
  const all = await commitsSince(runner, beforeHead, from);
  const checked: Array<{ commit: string; passed: boolean }> = [];
  for (const [index, commit] of Array.from(all.entries()).reverse()) {
    if (skip.includes(commit)) continue;
    // oxlint-disable-next-line no-await-in-loop -- Each verdict decides whether the next older commit is checked.
    const verdict = await checkFixes(commit);
    checked.push({ commit, passed: verdict.passed });
    if (verdict.passed)
      return {
        record: { head: commit, dropped: all.slice(index + 1), checked },
        kept: all.slice(0, index + 1),
        checked,
      };
    if (verdict.kind === "timeout") break;
  }
  return { record: undefined, kept: undefined, checked };
}
