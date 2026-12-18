// What a pull request review's turns leave in the task worktree, and what the coordinator does about it (ADR 0019): the
// first two turns change nothing, so whatever they leave is discarded, and the fix turn's commits are kept only when it
// ends cleanly. Private to `coordinator/sandcastle-runner/agent-turns.ts`.

import { readAgentResult } from "../agent-result-reading.ts";
import {
  PR_REVIEW_FIX,
  confirmedFindingsText,
  fixOutcomes,
  type FixReport,
  type ListedFinding,
} from "../pr-review-result.ts";
import { prReviewFollowUp } from "../prompts.ts";

// The runner members these functions read; the runner class satisfies this structurally. The git reads go through the
// runner, because the browser review runner routes them through its own `exec`.
export interface WorktreeRunner {
  readHead: () => Promise<string>;
  readWorkingTreeStatus: () => Promise<string>;
  exec: (command: string) => Promise<{ stdout: string }>;
}

const SHA = /^[0-9a-f]{7,64}$/u;

// The commits after `from`, oldest first. A `from` that is not a commit id is refused before it reaches a shell.
async function commitsSince(runner: WorktreeRunner, from: string, to: string) {
  if (!SHA.test(from) || !SHA.test(to))
    throw new Error("The task worktree's head is not a commit id");
  return (await runner.exec(`git rev-list --reverse ${from}..${to}`)).stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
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

// What the fix turn needs of a model turn: its reply, and whether the session can be resumed for it.
interface FixSession {
  stdout: string;
  resume?: unknown;
}

/** The fix turn (ADR 0019): `send` resumes the review's session with the fix prompt. Its commits are kept only when it
 * ends cleanly, with a usable reply that fixes something, and no uncommitted change; otherwise everything it left is
 * discarded and the report says why. The run's own abort ends the phase. */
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
  }: {
    from: FixSession;
    findings: readonly ListedFinding[];
    confirmed: readonly ListedFinding[];
    beforeHead: string;
    signal: AbortSignal | undefined;
    shape: { architectureReview?: boolean };
    send: (prompt: string) => Promise<FixSession>;
    recordDiscard: (discarded: {
      commits: string[];
      files: string[];
    }) => Promise<void> | undefined;
  },
): Promise<FixReport> {
  let failure: string | undefined;
  let outcomes: ReturnType<typeof fixOutcomes> | undefined;
  if (typeof from.resume !== "function")
    failure = "The review's session could not be resumed to fix it.";
  else {
    try {
      const fixed = await send(
        await prReviewFollowUp(
          "pr-review-fix",
          confirmedFindingsText(findings),
        ),
      );
      const read = readAgentResult(fixed.stdout, PR_REVIEW_FIX, shape);
      if (read.kind === "valid")
        outcomes = fixOutcomes(
          read.output as Record<string, unknown>,
          confirmed.length,
        );
      else failure = "The fix turn's reply could not be used.";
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
  if (!failure && anyFixed && left.commits.length === 0)
    failure = "The fix turn made no commit.";
  if (failure || !anyFixed) {
    const discarded = await discardLeftBehind(runner, beforeHead);
    if (discarded) await recordDiscard(discarded);
  }
  if (failure) return { failure: `${failure} Its changes were discarded.` };
  return { outcomes: outcomes!, commits: anyFixed ? left.commits : [] };
}
