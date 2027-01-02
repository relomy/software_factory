// The comment `update-branch` leaves on the pull request: what happened, and for a resolved conflict the files and the
// resolution. Private to `coordinator/update-branch.ts`.
import { STOP_SIGNAL_SENDERS, type StopSignal } from "../run-abort.ts";
import { neutralizeMentions } from "../mentions.ts";

export const UPDATE_BRANCH_MARKER_PREFIX = "software-factory-update-branch:";

/** How the run ended, as the comment reads it; the outcome is one the run record names. */
export type UpdateBranchEnd =
  | { outcome: "up-to-date"; baseBranch: string }
  | {
      outcome: "updated";
      baseBranch: string;
      commit: string;
      conflicted: string[];
      remergeDiff: string;
    }
  | { outcome: "needs-human"; reason: string; question?: string }
  // Stopped by a signal before the push.
  | { outcome: "needs-human"; stopSignal: StopSignal }
  | { outcome: "checks-failed"; detail: string }
  | { outcome: "push-rejected"; detail: string };

const DIFF_LINE_LIMIT = 150;
const DIFF_CHARACTER_LIMIT = 12_000;
const DETAIL_CHARACTER_LIMIT = 2_000;

// A fence longer than any run of backticks in the text, so the text cannot close it.
function fenced(text: string, language: string) {
  const longest = Math.max(
    0,
    ...(text.match(/`+/gu) ?? []).map((run) => run.length),
  );
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${text}\n${fence}`;
}

function shortened(diff: string) {
  const all = diff.split("\n");
  let kept = all.slice(0, DIFF_LINE_LIMIT).join("\n");
  if (kept.length > DIFF_CHARACTER_LIMIT)
    kept = kept.slice(0, DIFF_CHARACTER_LIMIT);
  const keptLines = kept.split("\n").length;
  return keptLines < all.length || kept.length < diff.length
    ? `${kept}\n… shortened: ${all.length - keptLines} more line${all.length - keptLines === 1 ? "" : "s"}; run \`git show --remerge-diff\` on the merge commit for all of it`
    : kept;
}

const clip = (text: string) =>
  text.length > DETAIL_CHARACTER_LIMIT
    ? `${text.slice(0, DETAIL_CHARACTER_LIMIT)}…`
    : text;

function body(end: UpdateBranchEnd) {
  switch (end.outcome) {
    case "up-to-date":
      return `This branch already contains the tip of \`${end.baseBranch}\`, so there is nothing to merge. Nothing was pushed.`;
    case "updated": {
      const merged = `Merged \`${end.baseBranch}\` into this branch as \`${end.commit.slice(0, 12)}\`; the setup and checks passed on the merge commit before it was pushed.`;
      if (!end.conflicted.length) return merged;
      return [
        merged,
        "",
        `It had conflicts, which the model resolved in ${end.conflicted.length === 1 ? "this file" : "these files"}:`,
        "",
        ...end.conflicted.map((file) => `- \`${file}\``),
        "",
        "The resolution, as `git show --remerge-diff` shows it:",
        "",
        fenced(shortened(end.remergeDiff), "diff"),
        "",
        "The merge changed this branch's code. Apply `agent:review` to review it.",
      ].join("\n");
    }
    case "needs-human":
      if ("stopSignal" in end)
        return [
          "Cancelled before it finished. Nothing was pushed, so the branch is as it was.",
          "",
          `The run received ${end.stopSignal}. ${STOP_SIGNAL_SENDERS}`,
          "",
          "Apply `agent:update-branch` again if it is still wanted.",
        ].join("\n");
      return [
        "Nothing was pushed, and this pull request needs a person.",
        "",
        neutralizeMentions(end.reason),
        ...(end.question
          ? ["", `The question: ${neutralizeMentions(end.question)}`]
          : []),
      ].join("\n");
    case "checks-failed":
      return [
        "The merge was made, but the setup or checks failed on the merge commit, so nothing was pushed.",
        "",
        fenced(clip(end.detail), "text"),
      ].join("\n");
    case "push-rejected":
      return [
        "The push was rejected, so nothing was pushed; the branch is as it was, and any commits that arrived during the run are untouched. No other branch or pull request was opened.",
        "",
        fenced(clip(end.detail), "text"),
      ].join("\n");
  }
}

/** The comment's text, with the marker that names the run. */
export function updateBranchComment(runId: string, end: UpdateBranchEnd) {
  return `<!-- ${UPDATE_BRANCH_MARKER_PREFIX}${runId} -->\n### Update branch\n\n${body(end)}\n`;
}
