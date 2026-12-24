// The ended-run report's section for a result report that stayed invalid after the resume, and for a review whose
// result was unreadable: the raw blocks as evidence, the head the model left and how to keep it. Private to
// `coordinator/report.ts`.
import { neutralizeMentions } from "../mentions.ts";
import {
  savedCommitCommands,
  unreadableReviewNote,
} from "../ended-run-text.ts";
import { fenceFor, neutralizeMarkers } from "../markers.ts";

/** An unusable `<factory-result>`, as the engine recorded it: the error, every raw block and each turn's evidence. */
interface RawResult {
  error: string;
  blocks: string[];
  turns: { evidence?: string | null }[];
}

/** A recorded phase, as far as this section reads it. */
interface UnusableResultEntry {
  phase: string;
  status: string;
  invalidResult?: RawResult;
  modelWork?: { head?: string | null } | null;
  checksError?: string | null;
  commits?: { sha: string }[];
}

/** The fields of the ended run this section reads. */
export interface UnusableResultState {
  history?: UnusableResultEntry[];
  unreadableReview?: {
    comment?: { status?: string; error?: string } | null;
  } | null;
  publication?: {
    pullRequest?: unknown;
    commit?: string | null;
    branch?: string | null;
  } | null;
  executionConfig?: {
    repositoryPath?: string;
    branch?: string;
    runner?: string;
  } | null;
  /** The run's independent repository, which holds the saved commit; absent from a legacy record. */
  runRepository?: { repositoryPath?: string };
}

// The phase whose `<factory-result>` block was still invalid after the resume, as the engine recorded it.
function invalidResultEntry(state: UnusableResultState) {
  return [...(state.history ?? [])]
    .reverse()
    .find((item) => item.status === "invalid-result");
}

// A turn's position among all recorded turns, not among those that left evidence.
function turnLabel(index: number, total: number) {
  if (total <= 1) return "turn";
  return index === 0 ? "first turn" : "resumed turn";
}

// The error, every raw block (fenced longer than any backtick run inside it) and the evidence paths of an unusable
// result. The raw text is evidence for the human only: nothing in it is used. Both are untrusted text in a comment
// body, so each is marker-neutralized (see `neutralizeMarkers`), and the error line is mention-neutralized too (see
// `neutralizeMentions`).
function rawResultLines({ error, blocks, turns }: RawResult) {
  const lines = [`Error: ${neutralizeMentions(neutralizeMarkers(error))}`];
  blocks.forEach((rawBlock, index) => {
    const block = neutralizeMarkers(rawBlock);
    const fence = fenceFor(block);
    lines.push(
      "",
      blocks.length > 1
        ? `Raw block ${index + 1} of ${blocks.length}:`
        : "Raw block:",
      "",
      fence,
      block,
      fence,
    );
  });
  lines.push(
    "",
    "Evidence (relative to the state directory):",
    ...turns
      .map((turn, index) => ({ turn, index }))
      .filter(({ turn }) => turn.evidence)
      .map(
        ({ turn, index }) =>
          `- ${turnLabel(index, turns.length)}: ${turn.evidence}`,
      ),
    "",
  );
  return lines;
}

// A review whose result was unreadable and left no reviewer commit: the factory finished its own steps, so the run
// is `human-review`, but only the structured verdict is missing and the pull request was not marked ready.
export function unreadableReviewLines(state: UnusableResultState) {
  return [
    unreadableReviewNote(state)!,
    "",
    ...rawResultLines(invalidResultEntry(state)!.invalidResult!),
  ];
}

// An implementation, correction or review phase whose `<factory-result>` block was still invalid after the resume.
// The summary, the choices and the head come from elsewhere (git, the checks): never from the damaged text.
export function invalidResultLines(state: UnusableResultState) {
  const entry = invalidResultEntry(state)!;
  const lines = [
    `This run stopped because the model's result report was unusable and nothing from it was used. The coordinator did not judge the model's code from it; it kept only what git and its own checks show. The ${entry.phase} phase's <factory-result> block was still invalid after the one resume.`,
    "",
    ...rawResultLines(entry.invalidResult!),
  ];
  const head = entry.modelWork?.head;
  if (!head) {
    lines.push(
      "The model's head did not move, so there is nothing to check or preserve.",
    );
    return lines;
  }
  lines.push(
    entry.phase === "review"
      ? `The reviewer left commit ${head} on the local task branch. No final checks ran on it, and nothing was pushed or published.`
      : entry.checksError
        ? `The model left commit ${head} on the local task branch. The configured checks could not complete on it (${neutralizeMentions(neutralizeMarkers(entry.checksError))}), so nothing is known about whether it passes. Nothing was pushed or published.`
        : `The model left commit ${head} on the local task branch. The configured checks ran on it, once, with no correction. Nothing was pushed or published.`,
  );
  if (entry.commits?.length)
    lines.push(
      "",
      `The ${entry.phase} phase made ${entry.commits.length} ${entry.commits.length === 1 ? "commit" : "commits"}: ${entry.commits.map(({ sha }) => sha).join(", ")}.`,
    );
  if (entry.phase === "review") lines.push(...reviewEndLines(state));
  const { repositoryPath, branch, runner } = state.executionConfig ?? {};
  if (head === state.publication?.commit) {
    lines.push("", "That commit is already on the remote.");
  } else if (runner === "sandcastle" && repositoryPath && branch) {
    // The reviewer's commit sits on the published head, so it goes to the pull request's own branch.
    const commands = savedCommitCommands(state, {
      sourcePath: repositoryPath,
      branch,
      pushBranch: state.publication?.branch,
    });
    if (!commands) {
      lines.push(
        "",
        "The saved run has no run repository, so no command is printed: the commit is not in the source checkout.",
      );
      return lines;
    }
    lines.push(
      "",
      "Fetch the commit from the run repository into the source checkout and keep it on a local branch there first (the cleanup deletes the task branch; the command fails if that branch already exists):",
      "",
      "```",
      commands.preserve,
      "```",
      "",
      "Then, to publish it, push it deliberately from the source checkout (the coordinator never does):",
      "",
      "```",
      commands.push,
      "```",
    );
  }
  return lines;
}

// What a review end that did not complete left on the pull request.
function reviewEndLines(state: UnusableResultState) {
  const { comment } = state.unreadableReview ?? {};
  if (!state.publication?.pullRequest)
    return ["No pull request exists, so no comment was posted."];
  return [
    "The pull request was left as it was: not edited, not marked ready, and with no usual review comment.",
    comment?.status === "posted"
      ? "The raw block was posted on the pull request as a comment."
      : `The raw block could not be posted on the pull request as a comment (${comment?.error ?? "no comment was written"}).`,
  ];
}
