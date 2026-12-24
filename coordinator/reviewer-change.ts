// What the reviewer changed in an implement run, as the handoff tier's reason says it (GLOSSARY.md). The diff of each
// review that committed is saved when it ends (`reviewerChanges`); everything here is pure and reads the saved run.
import { codeSpan, neutralizeMarkers } from "./markers.ts";
import type { ChangedFile } from "./publication.ts";

/** One review's commit: the diff from the head it reviewed to the head it left. */
export interface ReviewerChange {
  head: string;
  resultHead: string;
  files: ChangedFile[];
}

/** The part of the saved run this reads. */
export interface ReviewerChangeRun {
  reviewedHeads: { head: string; resultHead?: string }[];
  history: { phase: string; modelWork?: { head?: string | null } | null }[];
  reviewerChanges?: unknown;
  publication?: unknown;
}

const SHOWN_PATHS = 3;
const PULL_URL = /^(https:\/\/github\.com\/[^/\s]+\/[^/\s]+)\/pull\/\d+$/u;

const isLineCount = (value: unknown) =>
  Number.isInteger(value) && (value as number) >= 0;

/** Whether a saved changed file is a path with line counts, or a path marked binary. */
export function isChangedFile(value: unknown) {
  const file = value as Record<string, unknown> | null;
  if (typeof file?.path !== "string") return false;
  return "binary" in file
    ? file.binary === true
    : isLineCount(file.added) && isLineCount(file.deleted);
}

/** A review that committed and then failed: its commit is on the phase's entry, not on a reviewed head. */
export const hasUnrecordedReviewCommit = (
  history: ReviewerChangeRun["history"],
) =>
  history.some(
    (entry) => entry.phase === "review" && Boolean(entry.modelWork?.head),
  );

function savedChange(saved: unknown, head: string, resultHead: string) {
  if (!Array.isArray(saved)) return undefined;
  const change = saved.find(
    (entry: ReviewerChange | null) =>
      entry?.head === head && entry.resultHead === resultHead,
  ) as ReviewerChange | undefined;
  return Array.isArray(change?.files) && change.files.every(isChangedFile)
    ? change
    : undefined;
}

// The compare page shows exactly the reviewer's change only when the reviews that committed follow one another on one
// chain of heads: an implementer commit between them would show too.
function linkOf(
  { reviewedHeads, publication }: ReviewerChangeRun,
  commits: ReviewerChange[],
) {
  const url = (publication as { pullRequest?: { url?: unknown } } | undefined)
    ?.pullRequest?.url;
  const repository =
    typeof url === "string" ? PULL_URL.exec(url)?.[1] : undefined;
  if (!repository) return undefined;
  let end = commits[0]!.head;
  for (const { head, resultHead } of reviewedHeads) {
    if (!resultHead) return undefined;
    if (resultHead === head && head !== end) continue;
    if (head !== end) return undefined;
    end = resultHead;
  }
  return `${repository}/compare/${commits[0]!.head}...${end}`;
}

/**
 * What the reviewer's commits changed together, with a link to exactly that change when one is certain; undefined
 * when any of the commits has no readable saved diff.
 */
export function reviewerChangeText(run: ReviewerChangeRun) {
  if (hasUnrecordedReviewCommit(run.history)) return undefined;
  const commits: ReviewerChange[] = [];
  for (const { head, resultHead } of run.reviewedHeads) {
    if (!resultHead || resultHead === head) continue;
    const change = savedChange(run.reviewerChanges, head, resultHead);
    if (!change) return undefined;
    commits.push(change);
  }
  if (commits.length === 0) return undefined;
  const totals = new Map<string, { added: number; deleted: number }>();
  for (const file of commits.flatMap((commit) => commit.files)) {
    const total = totals.get(file.path) ?? { added: 0, deleted: 0 };
    if ("added" in file) {
      total.added += file.added;
      total.deleted += file.deleted;
    }
    totals.set(file.path, total);
  }
  const paths = [...totals.keys()].sort();
  // A commit with no changed path has nothing to say.
  if (paths.length === 0) return undefined;
  const added = [...totals.values()].reduce((sum, t) => sum + t.added, 0);
  const deleted = [...totals.values()].reduce((sum, t) => sum + t.deleted, 0);
  const shown = paths.slice(0, SHOWN_PATHS).map(codeSpan);
  if (paths.length > SHOWN_PATHS)
    shown.push(`and ${paths.length - SHOWN_PATHS} more`);
  const link = linkOf(run, commits);
  return `${paths.length} ${paths.length === 1 ? "file" : "files"}, +${added}/-${deleted} (${neutralizeMarkers(shown.join(", "))})${link ? `, [view](${link})` : ""}`;
}
