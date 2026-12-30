// The ended-run report's "Verified facts" section: the writer identity, the commits and branches, the sandbox hook
// and ignore outcomes, the publication, the last check attempt with its attribution and the last completed review,
// each read from the run record, never from the model's text. Private to `coordinator/report.ts`.
import type { RunHandoff } from "../handoff-tier.ts";
import { describeCheckTimeout } from "../check-timeout.ts";
import { codeSpan, inertLine } from "../markers.ts";
import type { RecordedCheckAttempt } from "../phase-execution-types.ts";
import {
  commitLine,
  describeCommits,
  type UnpushedCommits,
} from "../unpushed-commits.ts";
import { describeSandboxHooks } from "../sandbox-hooks.ts";
import { describeSandcastleIgnore } from "../sandcastle-ignore.ts";
import {
  parseSavedWriterIdentity,
  type WriterIdentity,
} from "../writer-session.ts";

/** A recorded phase, as far as this section reads it. */
interface VerifiedFactsEntry {
  phase: string;
  status: string;
  result?: {
    head?: string | null;
    reviewedHead?: string | null;
    result?: string;
  } | null;
  modelWork?: { head?: string | null; reviewedHead?: string | null } | null;
}

/** What check-attribution.ts records beside an `unknown` attribution. */
interface UnknownEvidence {
  commit?: string;
  command?: string;
  exitCode?: number;
  timedOutAfterMs?: number;
  message?: string;
}

/** A failing check and where it came from, as check-attribution.ts recorded it. */
interface AttributedFailure {
  check: string;
  attribution: string;
  reason?: string;
  evidence?: UnknownEvidence;
}

/** One coordinator check run, as the engine recorded it. */
interface CheckAttempt extends RecordedCheckAttempt {
  attempt: number;
  head: string;
  result: string;
  attribution?: AttributedFailure[];
}

/** The fields of the ended run this section reads. */
interface VerifiedFactsState {
  /** The identity the run's GitHub writes used, as the run recorded it: any JSON value, read by the saved parser. */
  writerIdentity?: unknown;
  startingCommit?: string;
  currentHead?: string;
  executionConfig?: {
    runner?: string;
    branch?: string;
    /** The configured check commands, in order; `check-NN` is the NNth. Absent from runs saved before they were kept. */
    checkCommands?: unknown;
  } | null;
  sandboxHooks?: { outcome: string } | null;
  sandcastleIgnore?: { outcome: string } | null;
  workspace?: {
    kind?: string;
    foundHead?: string | null;
    expectedHead?: string | null;
    fetchWarning?: string;
  } | null;
  hookBypass?: { hookChanges?: { commit: string; paths: string[] }[] } | null;
  /** Commits left on the task branch at the deadline; written by `rescueUnpushedCommits` (unpushed-commits.ts). */
  unpushedCommits?: UnpushedCommits;
  publication?: {
    branch?: string | null;
    pullRequest?: { url?: string; number?: number } | null;
  } | null;
  checkAttempts?: CheckAttempt[];
  /** The head a correction reported completion on without a commit (`check-correction.ts`). */
  unchangedCorrection?: { head: string } | null;
  reviewedHeads?: { head: string; resultHead?: string }[];
  history?: VerifiedFactsEntry[];
  handoff?: RunHandoff;
}

export function appendVerifiedFacts(
  lines: string[],
  state: VerifiedFactsState,
) {
  lines.push("", "### Verified facts", "");
  if (state.writerIdentity)
    lines.push(`- ${describeWriterIdentity(state.writerIdentity)}`);
  if (state.startingCommit)
    lines.push(`- Starting commit: ${state.startingCommit}`);
  const commits = taskCommits(state);
  lines.push(...commits.lines);
  if (state.currentHead && state.currentHead !== state.startingCommit)
    lines.push(`- Result commit: ${state.currentHead}`);
  // The branch the model worked on (Sandcastle runs only), at the last commit a phase made; the publication
  // branch below is a different ref.
  const taskBranch =
    state.executionConfig?.runner === "sandcastle"
      ? state.executionConfig.branch
      : null;
  if (taskBranch)
    lines.push(
      `- Task branch: ${taskBranch}${commits.head ? ` at ${commits.head}` : ""}`,
    );
  if (state.sandboxHooks && state.sandboxHooks.outcome !== "unavailable")
    lines.push(`- ${describeSandboxHooks(state.sandboxHooks)}`);
  if (
    state.sandcastleIgnore &&
    state.sandcastleIgnore.outcome !== "present-incomplete"
  )
    lines.push(`- ${describeSandcastleIgnore(state.sandcastleIgnore)}`);
  if (state.workspace) lines.push(`- ${describeWorkspace(state.workspace)}`);
  for (const { commit, paths } of state.hookBypass?.hookChanges ?? [])
    lines.push(`- Hook files changed in ${commit}: ${paths.join(", ")}`);
  const { branch, pullRequest } = state.publication ?? {};
  if (branch) lines.push(`- Branch: ${branch}`);
  if (pullRequest)
    lines.push(`- Pull request: ${pullRequest.url ?? pullRequest.number}`);
  if (state.handoff)
    lines.push(
      `- Handoff tier: ${state.handoff.tier}, for commit ${state.handoff.head}`,
      ...state.handoff.reasons.map((reason) => `  - ${reason}`),
    );
  const check = state.checkAttempts?.at(-1);
  if (check)
    lines.push(
      `- Checks ${check.result === "passed" ? "passed" : check.result} for commit ${check.head} (${checkAttemptNote(state, check)})`,
    );
  else lines.push("- Checks were not run.");
  if (check?.result === "passed") {
    const commands = state.executionConfig?.checkCommands;
    // The "Checks and review" line shortens this list; here it stays whole.
    if (
      Array.isArray(commands) &&
      commands.length > 0 &&
      commands.every(
        (command) => typeof command === "string" && command.trim() !== "",
      )
    )
      lines.push(
        `- Configured checks: ${commands.map((command: string) => codeSpan(inertLine(command).trim())).join(", ")}`,
      );
  }
  const timeout = describeCheckTimeout(state);
  if (timeout) lines.push(`- ${timeout.message}`);
  if (state.unpushedCommits)
    lines.push(...unpushedCommitLines(state.unpushedCommits));
  // Attribution comes from re-running the checks on the starting commit, never from the model's text.
  lines.push(...failingCheckLines(state));
  const review = [...(state.history ?? [])]
    .reverse()
    .find((entry) => entry.phase === "review" && entry.status === "completed");
  if (review)
    lines.push(
      `- Review ${review.result!.result} commit ${review.result!.reviewedHead}`,
    );
}

// The commits the run left on its task branch at its deadline: how many, their subjects, where they are, what became of
// their push, and that they passed neither the final checks nor the hook gate.
function unpushedCommitLines({
  commits,
  branch,
  taskRef,
  workspace,
  push,
  note,
}: UnpushedCommits) {
  const where = `branch ${branch}, ref ${taskRef}${workspace ? `, workspace ${workspace}` : ""}`;
  return [
    `- ${describeCommits(commits)} left on the task branch at the deadline (${where}). They have not passed the final checks or the hook gate, and are not counted as fixes:`,
    ...commits.map(
      ({ sha, subject }) =>
        `  - ${commitLine({ sha, subject: inertLine(subject) })}`,
    ),
    push.status === "pushed"
      ? `- The commits were pushed to the draft pull request, which stays a draft.${note?.status === "failed" ? ` The note on it could not be posted: ${inertLine(note.error)}` : ""}`
      : `- The commits were not pushed: ${inertLine(push.error)}`,
  ];
}

/**
 * What a failing check is called: its command in a code span (so `@scope/pkg` or `*` in it is inert on GitHub), `Setup`, or its recorded name when the commands are not saved.
 * `executionConfig.checkCommands` is written by run-execution.ts; `check-NN` is the 1-based position in that list,
 * named by checkName in sandcastle-runner/check-execution.ts (docs/coordinator/target-repos.md).
 */
function checkLabel(state: VerifiedFactsState, check: string) {
  if (check === "setup") return "Setup";
  const number = /^check-(\d+)$/u.exec(check)?.[1];
  const commands = state.executionConfig?.checkCommands;
  const command: unknown =
    number && Array.isArray(commands)
      ? commands[Number(number) - 1]
      : undefined;
  return typeof command === "string" ? codeSpan(command) : check;
}

/** The line for one failing check: what failed on the checked commit and how the starting commit compared. */
function failingCheckText(
  state: VerifiedFactsState,
  { check, attribution, reason, evidence }: AttributedFailure,
  head: string,
) {
  const fails = `${checkLabel(state, check)} fails on ${head.slice(0, 7)}`;
  switch (attribution) {
    case "introduced":
      return `${fails} and passes on the starting commit, so this run broke it.`;
    case "pre-existing":
      return `${fails} and already failed on the starting commit, so it was not corrected.`;
    case "unknown":
      return `${fails}. Whether this run broke it is unknown${unknownReasonText(reason, evidence)}`;
    default:
      return `${fails} (${attribution})`;
  }
}

/** One line for each failure the checks attributed. A failure of a check that later passed on the same commit is not
 * blamed on the run (`flakyCheckLines`). */
function failingCheckLines(state: VerifiedFactsState) {
  const flakes = flakesOf(state);
  return [
    ...(state.checkAttempts ?? []).flatMap((attempt) =>
      (attempt.attribution ?? [])
        .filter(
          ({ check }) =>
            !flakes.some(
              (flake) =>
                flake.check === check && flake.failed.includes(attempt.attempt),
            ),
        )
        .map(
          (failure) => `- ${failingCheckText(state, failure, attempt.head)}`,
        ),
    ),
    ...flakyCheckLines(state, flakes),
  ];
}

/** A check that failed on the commit a correction left unchanged and passed there later: the attempts it failed, and
 * the one that passed it. */
interface Flake {
  check: string;
  failed: number[];
  passed: number;
}

function flakesOf(state: VerifiedFactsState) {
  const head = state.unchangedCorrection?.head;
  if (!head) return [];
  const flakes = new Map<string, Flake>();
  const attempts = (state.checkAttempts ?? []).filter(
    (attempt) => attempt.head === head,
  );
  for (const [index, attempt] of attempts.entries())
    for (const { check } of attempt.attribution ?? []) {
      const later = attempts
        .slice(index + 1)
        .find((next) => passedCheck(next, check));
      if (!later) continue;
      const flake = flakes.get(check);
      flakes.set(check, {
        check,
        failed: [...(flake?.failed ?? []), attempt.attempt],
        passed: later.attempt,
      });
    }
  return [...flakes.values()];
}

/** Whether an attempt shows the check passing. Every check runs even after one fails, so a failed attempt passed the
 * checks it does not list, unless setup failed and none ran. */
function passedCheck({ result, attribution }: CheckAttempt, check: string) {
  if (result === "passed") return true;
  return (
    result === "failed" &&
    attribution !== undefined &&
    !attribution.some(
      (failure) => failure.check === check || failure.check === "setup",
    )
  );
}

/** The checks that failed and then passed on the commit a correction left unchanged, so a flaky one gets noticed. */
function flakyCheckLines(state: VerifiedFactsState, flakes: Flake[]) {
  const head = state.unchangedCorrection?.head.slice(0, 7);
  // Checks with the same history share a line.
  const histories = new Map<string, string[]>();
  for (const { check, failed, passed } of flakes) {
    const history = `failed on ${failed.length === 1 ? "attempt" : "attempts"} ${failed.join(" and ")}, passed on attempt ${passed}`;
    histories.set(history, [
      ...(histories.get(history) ?? []),
      checkLabel(state, check),
    ]);
  }
  return [...histories].map(
    ([history, names]) =>
      `- ${names.join(", ")} failed, then passed on the same commit ${head} (${history}; a correction made no change to that commit). ${names.length === 1 ? "The check is" : "The checks are"} flaky.`,
  );
}

/** How the last check attempt relates to the attempt before it, for the "Checks" line. */
function checkAttemptNote(state: VerifiedFactsState, check: CheckAttempt) {
  const previous =
    check.attempt > 1
      ? [...(state.checkAttempts ?? [])]
          .reverse()
          .find((attempt) => attempt.attempt === check.attempt - 1)
      : undefined;
  const attemptText = `coordinator check attempt ${check.attempt}`;
  if (!previous) return attemptText;
  if (previous.result === "passed" && previous.head !== check.head) {
    const reviewCommit = state.reviewedHeads?.some(
      (review) =>
        review.head === previous.head &&
        review.resultHead === check.head &&
        review.head !== review.resultHead,
    );
    const reason = reviewCommit
      ? "re-checked after review commit"
      : "re-checked";
    return `${reason}; attempt ${previous.attempt} passed on ${previous.head}`;
  }
  if (previous.result === "failed")
    return `${attemptText}, after failed attempt ${previous.attempt}`;
  return `${attemptText}, after attempt ${previous.attempt} ${previous.result} on ${previous.head}`;
}

// What follows a commit of a phase that did not complete, by the phase's recorded status.
const PHASE_END_NOTES: Record<string, string> = {
  failed: " (the phase then failed)",
  "invalid-result": " (its result report was then unusable)",
};

const COMMIT_LABELS: Record<string, string> = {
  implementation: "Implementation",
  correction: "Correction",
  review: "Reviewer",
};

// Every commit the run's phases made, in order, from the recorded phase results, and the last of them. A reviewer
// commit is a review result head that differs from the head the review looked at (an unchanged head is recorded
// for writers-on runs too). A phase that failed after the model committed (the source git guard fires after the
// model finished) keeps that work as `modelWork`; it is reported as a commit of that phase.
function taskCommits(state: VerifiedFactsState) {
  const lines: string[] = [];
  let head = state.startingCommit;
  let last: string | undefined;
  for (const { phase, status, result, modelWork } of state.history ?? []) {
    const label = COMMIT_LABELS[phase];
    const recorded = status === "completed" ? result : modelWork;
    if (!label || !recorded?.head) continue;
    // A correction that changed nothing reports the head it was given: no commit to list.
    if (
      phase === "correction" &&
      status === "completed" &&
      recorded.head === head
    )
      continue;
    if (phase === "review" && recorded.head === (recorded.reviewedHead ?? head))
      continue;
    lines.push(
      `- ${label} commit: ${recorded.head}${PHASE_END_NOTES[status] ?? ""}`,
    );
    head = recorded.head;
    last = recorded.head;
  }
  return { lines, head: last };
}

// Why an `unknown` failure has no baseline, in plain words with the evidence (recorded by check-attribution.ts).
// Empty for a state recorded before reasons existed. It never claims the starting commit is red: unknown means no
// check result on it says anything.
function unknownReasonText(
  reason: string | undefined,
  evidence: UnknownEvidence | undefined,
) {
  const short = String(evidence?.commit ?? "").slice(0, 7);
  switch (reason) {
    case "baseline-setup-failed": {
      const how =
        evidence!.timedOutAfterMs === undefined
          ? evidence!.exitCode === undefined
            ? "failed"
            : `exited ${evidence!.exitCode}`
          : `timed out after ${evidence!.timedOutAfterMs}ms`;
      return `: setup failed on ${short} (\`${evidence!.command}\` ${how}), so no check ran on the starting commit`;
    }
    case "baseline-error":
      return `: the re-run on the starting commit ${short} failed to complete (${evidence!.message})`;
    case "no-baseline":
      return `: the head is the starting commit ${short}, so there is no baseline to compare with`;
    default:
      return "";
  }
}

function describeWriterIdentity(saved: unknown) {
  const identity = parseSavedWriterIdentity(saved);
  if (identity === "unrecognised")
    return "Writer identity: unrecognised writer identity";
  return describeKnownWriterIdentity(identity);
}

function describeKnownWriterIdentity(identity: WriterIdentity) {
  switch (identity.mode) {
    case "none":
      return "Writer identity: none (--no-writers; no GitHub writes were made)";
    case "github-app":
      return `Writer identity: GitHub App installation token (bot login: ${identity.login})`;
    case "explicit-credential":
      return `Writer identity: explicit scoped credential (${ghLogin(identity.login)})`;
    case "gh-fallback":
      return `Writer identity: gh fallback (${identity.login ? "current " : ""}${ghLogin(identity.login)})`;
    default: {
      const unhandled: never = identity;
      throw new Error(
        `Unhandled writer identity: ${JSON.stringify(unhandled)}`,
      );
    }
  }
}

function ghLogin(login: string | null) {
  return login ? `gh login: ${login}` : "gh login not resolved";
}

// Whether the run opened a worktree an earlier attempt left on the task branch, and what it found there (#1063).
function describeWorkspace(
  workspace: NonNullable<VerifiedFactsState["workspace"]>,
) {
  const warned = workspace.fetchWarning === "seen";
  if (workspace.kind !== "reused")
    return `Task worktree: fresh${warned ? "; Sandcastle reported a failed fetch" : ""}`;
  return `Task worktree: reused, found at ${workspace.foundHead ?? "unknown"}, expected ${workspace.expectedHead ?? "unknown"}; ${warned ? "Sandcastle reported a failed fetch" : "no failed-fetch warning from Sandcastle"}`;
}
