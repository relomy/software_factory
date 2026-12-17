// Text about an ended run that both the CLI summary (cli-output.ts) and the issue report (report.ts) print, in one
// place so neither depends on the other.
import { readRunOutcome } from "./run-outcome-read.ts";

interface SavedCommitState {
  history?: {
    status?: string;
    modelWork?: { head?: string | null } | null;
  }[];
  publication?: { commit?: string | null } | null;
  runRepository?: { repositoryPath?: string };
}

interface SavedCommitTarget {
  /** The operator's source checkout, where the saved branch is made and the push runs. */
  sourcePath: string;
  branch: string;
  pushBranch?: string | null;
}

interface UnreadableReviewState {
  publication?: { pullRequest?: unknown } | null;
  unreadableReview?: { comment?: unknown } | null;
}

// A phase that ended after the model committed (it failed, or its result report was unusable: `invalid-result`) left
// that commit only on the local task branch (`modelWork`) of the run's own repository, which the source checkout does
// not hold. This returns that commit and the commands for it: `preserve` fetches it from the run repository into the
// source checkout and keeps it on a `<branch>-saved-<sha7>` branch there that the cleanup does not delete, failing
// without moving the branch when one of that name already exists, and never writes to the remote; `push` runs from the
// source checkout after the preserve, a remote write the operator runs deliberately, to the task branch's name unless
// `pushBranch` names the pull request's branch. Null when no such phase saved a commit, the remote already holds it,
// or the record names no run repository (a legacy record: there is no fallback to the source checkout, ADR 0006).
export function savedCommitCommands(
  state: SavedCommitState,
  { sourcePath, branch, pushBranch = branch }: SavedCommitTarget,
) {
  const runRepository = state.runRepository?.repositoryPath;
  if (!runRepository) return null;
  const head = (state.history ?? [])
    .filter(
      (entry) =>
        ["failed", "invalid-result"].includes(entry.status!) &&
        entry.modelWork?.head,
    )
    .at(-1)?.modelWork!.head;
  if (!head || head === state.publication?.commit) return null;
  const repo = quote(sourcePath);
  const name = `${branch}-saved-${head.slice(0, 7)}`;
  return {
    head,
    preserve: `git -C ${repo} fetch ${quote(runRepository)} ${quote(head)} && git -C ${repo} branch ${quote(name)} ${quote(head)}`,
    push: `git -C ${repo} push origin ${quote(`${head}:refs/heads/${pushBranch}`)}`,
  };
}

export function quote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// An unreadable review that left no reviewer commit ends `human-review` (exit 0): the factory finished its own steps and
// only the verdict is missing. The pull request was neither marked ready nor edited, so the note says so; null for any
// other end.
export function unreadableReviewNote(state: UnreadableReviewState) {
  const outcome = readRunOutcome(state);
  if (outcome.status !== "human-review" || !outcome.unreadableReview)
    return null;
  const pullRequest = state.publication?.pullRequest;
  const caveat = "Exit 0 here does not mean the PR is ready.";
  if (!pullRequest)
    return `review result unreadable; there is no PR, so the raw review is in this report and the run state only. ${caveat}`;
  const left =
    (pullRequest as { draft?: boolean }).draft === true
      ? "PR left draft"
      : "PR left as it was";
  const { comment } = state.unreadableReview! as {
    comment?: { status?: string; error?: string } | null;
  };
  const posted =
    comment?.status === "posted"
      ? "raw review posted on the PR"
      : `the raw review could not be posted on the PR (${comment?.error ?? "no comment was written"})`;
  return `review result unreadable; ${posted}; ${left}. ${caveat}`;
}
