// The review's open findings, posted as inline comments of one pull request review. Private to
// `coordinator/publication.ts`. Best-effort: it never throws and never changes the run's end; a failure comes back as a
// reason the verdict comment shows in one line.
import { neutralizeMentions } from "../mentions.ts";
import { errorMessageText } from "../error-output.ts";
import { neutralizeMarkers } from "../markers.ts";
import { unsettledNote, type ReviewFinding } from "../review-findings.ts";
import type { PullRequest } from "./pull-request.ts";

interface InlineComment {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

/** The tracker methods the inline review needs; a tracker without them posts none. */
export interface InlineReviewTracker {
  readPullRequestDiffLines?: (request: {
    pullRequest: PullRequest;
  }) => Promise<Map<string, Set<number>>>;
  postInlineReview?: (request: {
    pullRequest: PullRequest;
    commit: string;
    marker: string;
    body: string;
    comments: InlineComment[];
  }) => Promise<{ posted: boolean; id?: number | null }>;
}

/** What happened to the inline review, as the run records it. */
export type InlineReviewOutcome =
  | { status: "skipped" }
  | { status: "none" }
  | { status: "exists" }
  | { status: "posted"; comments: number }
  | { status: "failed"; reason: string };

/** The mark of one review per run and head commit. */
export function inlineReviewMarker(taskId: string, head: string) {
  return `<!-- software-factory-inline-review:${taskId}:${head} -->`;
}

/** The mark every inline comment starts with, so the discussion reader drops it. */
export function inlineCommentMarker(taskId: string) {
  return `<!-- software-factory-inline-finding:${taskId} -->`;
}

function commentBody(marker: string, finding: ReviewFinding) {
  const lines = [
    marker,
    "",
    `**${finding.severity} ${finding.axis} finding, ${finding.disposition}: ${neutralizeMentions(neutralizeMarkers(finding.title))}**`,
    "",
    neutralizeMentions(neutralizeMarkers(finding.body)),
  ];
  const reason = unsettledNote(finding) ?? finding.reason;
  if (reason)
    lines.push("", `Reason: ${neutralizeMentions(neutralizeMarkers(reason))}`);
  return lines.join("\n");
}

/** One line with no host path or token, short enough for the verdict. */
function failureReason(error: unknown) {
  const text = errorMessageText(error)
    .replaceAll(
      // Any absolute or home path; not the slashes inside a URL or an API path.
      /(?<![\w./-])(?:~\/|\/(?=[\w.]))[^\s'"`]*/gu,
      "<path>",
    )
    .replaceAll(/\b(?:gh[pousr]_|github_pat_)\w+/gu, "<token>")
    .replaceAll(/\b(?:Bearer|token)\s+\S+/giu, "<token>")
    .replaceAll(/\s+/gu, " ")
    .trim();
  return neutralizeMarkers(text).slice(0, 200) || "unknown error";
}

/** The findings that can be posted inline: open ones whose line is on the right side of the diff. A suspicion the
 * settle turn ruled out needs no action, so it stays in the comment's folded details. */
function inlineFindings(
  findings: readonly ReviewFinding[],
  diffLines: Map<string, Set<number>>,
) {
  return findings.filter(
    ({ disposition, path, line, settle }) =>
      (disposition === "unresolved" || disposition === "declined") &&
      settle?.status !== "ruled-out" &&
      line !== null &&
      diffLines.get(path)?.has(line) === true,
  );
}

export async function postInlineFindings({
  tracker,
  pullRequest,
  commit,
  task,
  findings,
}: {
  tracker: InlineReviewTracker;
  pullRequest: PullRequest;
  commit: string;
  task: { id: string };
  findings: readonly ReviewFinding[] | null | undefined;
}): Promise<InlineReviewOutcome> {
  const { readPullRequestDiffLines, postInlineReview } = tracker;
  if (!readPullRequestDiffLines || !postInlineReview || !findings?.length)
    return { status: "skipped" };
  try {
    const open = findings.filter(
      ({ disposition, line }) => disposition !== "fixed" && line !== null,
    );
    if (open.length === 0) return { status: "none" };
    const diffLines = await readPullRequestDiffLines.call(tracker, {
      pullRequest,
    });
    const postable = inlineFindings(findings, diffLines);
    if (postable.length === 0) return { status: "none" };
    const commentMarker = inlineCommentMarker(task.id);
    const comments = postable.map((finding) => ({
      path: finding.path,
      line: finding.line!,
      side: "RIGHT" as const,
      body: commentBody(commentMarker, finding),
    }));
    const marker = inlineReviewMarker(task.id, commit);
    const result = await postInlineReview.call(tracker, {
      pullRequest,
      commit,
      marker,
      body: `${marker}\n${commentMarker}\n\nInline findings of run \`${task.id}\` on commit ${commit}.`,
      comments,
    });
    return result.posted
      ? { status: "posted", comments: comments.length }
      : { status: "exists" };
  } catch (error) {
    return { status: "failed", reason: failureReason(error) };
  }
}

/** The verdict's line for a failed inline post, or nothing. */
export function inlineFailureLine(outcome: InlineReviewOutcome) {
  return outcome.status === "failed"
    ? `\nInline comments not posted: ${outcome.reason}\n`
    : "";
}
