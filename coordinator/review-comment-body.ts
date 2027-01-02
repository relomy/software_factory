import { readReview, type SavedReviewState } from "./saved-review.ts";
import { inertProse, neutralizeMentions } from "./mentions.ts";
import {
  formatReviewDetails,
  formatReviewSummary,
} from "./run-report-summary.ts";
import {
  inertFindingMarkdown,
  inertLine,
  inertModelMarkdown,
  neutralizeMarkers,
  oneLine,
} from "./markers.ts";
import {
  checkBeforeMergingParts,
  fixedFindingLines,
  reviewOutcome,
  ruledOutFindingLines,
} from "./review-gate.ts";
import {
  NO_SOURCE_ISSUE_NOTICE,
  reviewHadNoSource,
} from "./review-no-source.ts";
import {
  standardsReviewSection,
  type StandardsReviewRecord,
} from "./standards-review-comment.ts";
import { runHandoff, type HandoffRun } from "./handoff-tier.ts";

// The lines are the model's text. One line each, and no `</details>` or `<summary` in them, so they cannot close the
// section early or open another; the standards review's section follows this one.
function foldedSection(
  title: string,
  lines: string[],
  shown: (line: string) => string = inertLine,
) {
  return [
    "<details>",
    `<summary>${title} (${lines.length})</summary>`,
    "",
    ...lines.map((line) => neutralizeMentions(shown(line))),
    "",
    "</details>",
  ].join("\n");
}

const processFlagsSection = (lines: string[]) =>
  foldedSection("Review process flags", lines);

// The note the coordinator appends to a finding's body, behind the fence that closes it.
const NOTE_AFTER_FENCE =
  /^([ \t]*(?:`{3,}|~{3,}))[ \t]+(?=Not fixed: |Could not settle: |The settle turn gave no answer\.$)/mu;

// A finding's bullet when the verdict comes first. It keeps its lines and code blocks, indented under the bullet, so a
// fence it leaves open ends with the bullet. A fence that opens a body, or closes one with a note behind it, is given
// its own line, where it is one.
const findingItem = (line: string) =>
  inertProse(
    inertFindingMarkdown(
      line
        .replace(/^([^\n]*?\):) (?=```|~~~)/u, "$1\n")
        .replace(NOTE_AFTER_FENCE, "$1\n")
        .replaceAll(/\r\n?/gu, "\n")
        .replaceAll(/\n(?=[^\n])/gu, "\n  "),
    ),
  );

// A ruled-out finding's line in that comment, judged for code once it is one line.
const ruledOutItem = (line: string) =>
  inertFindingMarkdown(oneLine(neutralizeMarkers(line)));

// A part of the write-up as a quote, so a fence, `<pre>` or the like it leaves open ends with the part.
const quoted = (part: string) =>
  part
    .split(/\r\n?|\n/u)
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");

function writeUpParts({ summary, details }: ReturnType<typeof readReview>) {
  const parts: string[] = [];
  if (summary) parts.push(formatReviewSummary(summary));
  if (details) parts.push(formatReviewDetails(details));
  return parts;
}

const reviewEvidence = (parts: string[]) =>
  `<details>\n<summary>Review evidence</summary>\n\n${parts.join("\n\n")}\n\n</details>`;

// The first line of a pull request review's comment (#1262), from the same outcome that decides the hold.
function verdictLine(
  { held, unresolvedFindings, unmetCriteria }: ReturnType<typeof reviewOutcome>,
  fixed: number,
) {
  const left = unresolvedFindings.length + unmetCriteria.length;
  const verdict = held
    ? `${left} required ${left === 1 ? "fix" : "fixes"} left before merging.`
    : "No merge blockers found.";
  const done = fixed
    ? ` The review fixed ${fixed} ${fixed === 1 ? "problem" : "problems"}.`
    : "";
  return `**${verdict}${done}**`;
}

// What the coordinator writes from the structured result, so "Check before merging" is complete by construction. A pull
// request review opens with the verdict and leaves out an empty list, which the verdict already says.
function findingSections(
  saved: ReturnType<typeof readReview>,
  { owned, verdictFirst }: { owned: boolean; verdictFirst: boolean },
) {
  const outcome = reviewOutcome(saved);
  // Only a record saved before #1292 has criteria.
  const left = outcome.unmetCriteria.length
    ? "The review left a required finding unresolved or a criterion unmet."
    : "The review left a required finding unresolved.";
  const { needsAction, processFlags, emptyLine } =
    checkBeforeMergingParts(saved);
  const line = verdictFirst ? findingItem : inertProse;
  const check: string[] = [];
  if (needsAction.length || !verdictFirst)
    check.push(
      [
        "**Check before merging:**",
        ...(outcome.held
          ? [
              // A pull request the factory does not own is never converted or marked ready, so it is not said to be a
              // draft.
              owned
                ? `The pull request stays a draft: ${left.replace("The", "the")}`
                : `${left} The factory does not own this pull request, so it left its draft state as it was.`,
            ]
          : []),
        ...(needsAction.length ? needsAction : [emptyLine]).map((text) =>
          line(text),
        ),
      ].join("\n"),
    );
  const fixedLines = saved.prReview ? fixedFindingLines(saved) : [];
  const fixed = fixedLines.length
    ? [["**Fixed by the review:**", ...fixedLines.map(line)].join("\n")]
    : [];
  const ruledOutLines = saved.prReview ? ruledOutFindingLines(saved) : [];
  const ruledOut = ruledOutLines.length
    ? [
        foldedSection(
          "Ruled out by the settle turn",
          ruledOutLines,
          verdictFirst ? ruledOutItem : inertLine,
        ),
      ]
    : [];
  if (verdictFirst)
    return [
      verdictLine(outcome, fixedLines.length),
      ...check,
      ...fixed,
      ...ruledOut,
    ];
  const flags = processFlags.length ? [processFlagsSection(processFlags)] : [];
  return [...check, ...flags, ...ruledOut, ...fixed];
}

export function buildReviewCommentBody({
  marker,
  state,
  published,
  task,
  unmetNote,
  descriptionNote,
  screenshotSection = "",
  inlineNotice = "",
}: {
  marker: string;
  state: HandoffRun &
    SavedReviewState & {
      // The one line about the checks the review's fix commits failed, and what became of them.
      reviewFixChecksNote?: string | null;
      // The implement run's standards review (ADR 0020); absent for a run that had none, such as a pull request review.
      standardsReview?: StandardsReviewRecord | null;
      sourceAssociation?: unknown;
      prEditRequired?: boolean;
      pullRequestReview?: {
        diffEmpty?: boolean;
        factoryOwned?: boolean;
        targetBranch: string;
        mergeBase: string;
        head: string;
      } | null;
    };
  published: { commit: string };
  task: { id: string };
  // The coordinator's own line, above everything the reviewer wrote.
  unmetNote?: string;
  // What became of the description the review corrected (ADR 0019): the coordinator's own line, set by `completeReview`.
  descriptionNote?: string;
  // The screenshots and the notice of inline comments that failed. In a verdict-first comment they are above the
  // collapsed write-up; in any other they end the comment.
  screenshotSection?: string;
  inlineNotice?: string;
}) {
  const saved = readReview(state);
  // A PR whose diff against its target was empty at the reviewed head has nothing to review. A reviewer commit makes the diff non-empty.
  const comparison = state.pullRequestReview;
  const nothingToReview =
    comparison?.diffEmpty === true && published.commit === comparison.head;
  // A pull request review with structured findings. An Implement run's review saves findings too, and has no comparison.
  const verdictFirst = Boolean(
    comparison && !nothingToReview && saved.prReview && saved.saved,
  );
  // Shown here in the open, unless a verdict comes first: then it is collapsed and last.
  const review = verdictFirst ? [] : writeUpParts(saved);
  if (saved.saved)
    review.push(
      ...findingSections(saved, {
        owned: comparison?.factoryOwned !== false,
        verdictFirst,
      }),
    );
  if (descriptionNote) review.push(descriptionNote);
  if (state.reviewFixChecksNote)
    review.push(inertProse(state.reviewFixChecksNote));
  // The result carried a corrected body that the factory could not apply to a pull request it does not own.
  if (
    state.prEditRequired &&
    !saved.prReview &&
    comparison?.factoryOwned === false
  )
    review.push(
      "The review corrected the pull request body, but the factory does not own this pull request, so the corrected body was not applied.",
    );
  // Last, so an unclosed tag or code fence in the model's text cannot hide what comes after it.
  if (state.standardsReview)
    review.push(standardsReviewSection(state.standardsReview));
  const notes = [
    unmetNote,
    reviewHadNoSource(state) ? `**${NO_SOURCE_ISSUE_NOTICE}**` : undefined,
  ].filter(Boolean);
  const top = notes.length ? `${marker}\n\n${notes.join("\n\n")}` : marker;
  const checks = `Final review of run \`${task.id}\` completed on commit ${published.commit}; the factory's checks passed on that commit.`;
  if (verdictFirst) {
    const parts = writeUpParts(saved).map((part) =>
      // Quoted first, so code is judged as the comment holds it. The mention pass runs again after the escapes, which
      // turn a tag, whose attributes it leaves as written, into prose.
      neutralizeMentions(inertModelMarkdown(quoted(part))),
    );
    const sections = [
      top,
      ...review,
      checks,
      screenshotSection.trim(),
      inlineNotice.trim(),
      parts.length ? reviewEvidence(parts) : "",
    ];
    return `${sections.filter(Boolean).join("\n\n")}\n`;
  }
  // An implement run's comment then has its handoff tier, on one line. `finish` saves the same function's result
  // from the same facts. A review-only run has no tier.
  const opening = comparison ? top : `${top}\n\n${handoffLine(state)}`;
  const narrative = review.length ? `\n${review.join("\n\n")}\n` : "";
  const body = nothingToReview
    ? `${top}\n\nNothing to review in this PR: its diff against \`${comparison.targetBranch}\` (merge-base ${comparison.mergeBase}, head ${comparison.head}) is empty, so no changes were reviewed. The factory's checks for run \`${task.id}\` passed on commit ${published.commit}.\n${narrative}`
    : `${opening}\n\n${checks}\n${narrative}`;
  return body + screenshotSection + inlineNotice;
}

function handoffLine(run: HandoffRun) {
  const { tier, reasons, head } = runHandoff(run);
  return `**Handoff tier: ${tier}** for commit ${head}: ${neutralizeMentions(reasons.join("; "))}`;
}
