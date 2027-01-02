// The ended-run report's fixed human summary: four lines, always in this order (Outcome, Your action, Links, Checks and
// review), followed by bounded excerpts of any items that caused the run to stop for the owner, or that a ready run left
// to check.
// Private to `coordinator/report.ts`.
import { readReview, type SavedReviewState } from "../saved-review.ts";
import {
  describeCheckTimeout,
  describeLimit,
  lastCheckTimeout,
} from "../check-timeout.ts";
import { blockerOf, type FaultKind, type ReasonKind } from "../reason-kind.ts";
import { plainCommentLine } from "../run-comment.ts";
import type { NextRequest } from "../run-outcome.ts";
import type { StopSignal } from "../run-abort.ts";
import { codeSpan, inertLine } from "../markers.ts";
import { readRunOutcome } from "../run-outcome-read.ts";
import { checkBeforeMergingParts, unresolvedLines } from "../review-gate.ts";
import {
  NO_SOURCE_ISSUE_SUMMARY,
  reviewHadNoSource,
} from "../review-no-source.ts";
import { WORKFLOW_FILES_NEED_HUMAN } from "../workflow-files-need-human.ts";
import {
  commitLine,
  describeCommits,
  type UnpushedCommits,
} from "../unpushed-commits.ts";

/** The fields of the ended run the summary reads. */
export interface HumanSummaryState extends SavedReviewState {
  status?: string;
  reasonKind?: ReasonKind | FaultKind | null;
  failedStage?: string;
  failedPhase?: string;
  publicationRecovered?: boolean;
  hookBypass?: { detected?: boolean } | null;
  setupFailure?: unknown;
  questions?: string[];
  blocker?: string | null;
  implementationReport?: { blocker?: string | null } | null;
  pullRequestReview?: unknown;
  sourceAssociation?: unknown;
  checkAttempts?: { result: string; diagnostic?: unknown }[];
  executionConfig?: { checkCommands?: unknown } | null;
  publication?: {
    pullRequest?: { url?: string; number?: number } | null;
  } | null;
  unreadableReview?: unknown;
  /** The receiver's automatic review follows this end: implementation is done, the review is still to come. */
  automaticReviewFollows?: boolean;
  /** The signal that stopped the run before it finished, and what a new request would then do. */
  stopSignal?: StopSignal;
  nextRequest?: NextRequest;
  /** Commits the run left on its task branch when its deadline passed; written by `rescueUnpushedCommits`. */
  unpushedCommits?: UnpushedCommits;
}

/** The run's Actions URL, when the coordinator ran inside one. */
export function actionsRunUrl(env: Record<string, string | undefined>) {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo } = env;
  const id = env.GITHUB_RUN_ID;
  return server && repo && id && /^\d+$/u.test(id)
    ? `${server}/${repo}/actions/runs/${id}`
    : undefined;
}

function needsYou(reason: string, action: string) {
  return { outcome: `⚠️ Needs you: ${reason}`, action };
}

function failed(reason: string, action: string) {
  return { outcome: `❌ Failed: ${reason}`, action };
}

// What the run came to, what the owner does next and the items that action is about: what stopped the run for them, or
// what a ready run left to check before merging.
interface Ending {
  outcome: string;
  action: string;
  items?: string[];
}

// A run a signal stopped: nothing broke, so the action is only how to ask again, if the work is still wanted. A
// refused request with a pull request open still has Review. A hook bypass whose correction the signal cut short is
// still there to judge, so it leads.
function cancelled(state: HumanSummaryState): Ending {
  const action = cancelledAction(state);
  if (state.status === "needs-human" && state.hookBypass?.detected)
    return needsYou(
      "a hook bypass was detected, and the run was cancelled before it finished",
      `Judge the commits the run made. ${action}`,
    );
  return { outcome: "⏹ Cancelled before it finished", action };
}

function cancelledAction(state: HumanSummaryState) {
  if (state.pullRequestReview)
    return "Request Review on the pull request again if it is still wanted.";
  switch (state.nextRequest) {
    case "recover-publication":
      return "Request it again if it is still wanted; that resumes publication where it stopped.";
    case "comment-first":
      return "Post a comment on the issue, then request it again if it is still wanted.";
    case "refused":
      return state.publication?.pullRequest
        ? "Request Review on the pull request if the work is still wanted."
        : "A new request would be refused. Open a new issue if the work is still wanted.";
    default:
      return "Request it again if it is still wanted.";
  }
}

function outcomeAndAction(state: HumanSummaryState): Ending {
  if (state.stopSignal) return cancelled(state);
  const outcome = readRunOutcome(state);
  const hasPullRequest = Boolean(state.publication?.pullRequest);
  switch (outcome.status) {
    case "human-review":
      if (outcome.unreadableReview)
        return needsYou(
          "the review result was unreadable",
          "Review the pull request yourself; the independent review did not finish.",
        );
      if (state.publicationRecovered)
        return needsYou(
          "publication recovered at the retained commit",
          "Request Review on the pull request to continue.",
        );
      if (state.automaticReviewFollows === true)
        return {
          outcome:
            "✅ Implementation done; the automatic review is still to come",
          action:
            "Wait for the automatic review. The pull request is ready for you when `agent:in-progress` is off it.",
        };
      return {
        outcome: "✅ Ready for review",
        action: hasPullRequest
          ? "Review the pull request. Merge it once any CI is green, or send it back."
          : "Review the result.",
        items: checkBeforeMergingItems(state),
      };
    case "needs-human":
      return needsHuman(state);
    case "checks-failed":
      return failed(
        state.setupFailure
          ? "the repository's setup did not complete"
          : "checks did not pass",
        "Open the details below, fix the cause, then re-run.",
      );
    case "failed":
      // A check timeout that ended the run is `timeout` too; it keeps its own text. A run's own deadline reads "Timed out"
      // even when a check timed out earlier in the run.
      if (outcome.stopCode === "timeout" && !describeCheckTimeout(state))
        return state.unpushedCommits
          ? timedOutWithCommits(state.unpushedCommits)
          : {
              outcome: "⏱ Timed out",
              action: "Re-run the task, or narrow it if it keeps running long.",
            };
      if (outcome.faultKind)
        return failed(
          "the factory could not use what the model returned",
          "Nothing is asked of you for this run; re-run it, and report the fault if it repeats.",
        );
      if (state.failedStage === WORKFLOW_FILES_NEED_HUMAN)
        return failed(
          "the change touches workflow files the factory may not publish",
          "Apply the workflow change yourself.",
        );
      const checkTimeout = lastCheckTimeout(state);
      if (checkTimeout)
        return failed(
          `${checkTimeout.check} (${plainCommentLine(checkTimeout.command, 120)}) hit its ${describeLimit(checkTimeout.limitMs)} limit`,
          "Raise the check's limit or speed the check up, then re-run.",
        );
      return failed(
        "a technical failure",
        "Read the error in the details below, then re-run once the cause is fixed.",
      );
    default:
      return needsYou(
        `the run ended as ${String(state.status)}`,
        "Open the details below.",
      );
  }
}

// A run that reached its deadline with commits on its task branch: they are not counted as fixes, and a re-run would
// do their work again.
function timedOutWithCommits({
  commits,
  push,
}: UnpushedCommits): Required<Pick<Ending, "items">> & Ending {
  const count = describeCommits(commits);
  const pushed = push.status === "pushed";
  return {
    outcome: pushed
      ? `⏱ Timed out; ${count} not yet checked pushed to the draft pull request`
      : `⏱ Timed out; ${count} not pushed`,
    action: pushed
      ? "Read the commits below on the draft pull request, and let CI test them, before re-running the task."
      : "Read the commits below in the workspace named in the details, and push them yourself, before re-running the task.",
    items: commits.map(commitLine),
  };
}

// A review-gate line without its list marker.
const withoutMarker = (line: string) => line.slice(2);

// The items `reviewText` counts as "to check before merging", in its order and without their list markers.
function checkBeforeMergingItems(state: HumanSummaryState) {
  const review = readReview(state);
  if (!review.saved) return [];
  return checkBeforeMergingParts(review).needsAction.map(withoutMarker);
}

function needsHuman(state: HumanSummaryState): Ending {
  const bypass = state.hookBypass?.detected === true;
  // Saved without a reason kind, a detected bypass is the whole reason.
  const kind =
    state.reasonKind ?? (bypass ? "correction-exhausted" : "question");
  const ending = needsHumanEnding(kind, state);
  if (!bypass) return ending;
  return {
    ...needsYou(
      "a hook bypass was detected",
      ending.items?.length
        ? "Judge the commits the run made and settle the items below, then re-run or discard the commits."
        : "Judge the commits the run made, then re-run or discard them.",
    ),
    items: ending.items,
  };
}

function needsHumanEnding(
  kind: ReasonKind | FaultKind,
  state: HumanSummaryState,
): Ending {
  switch (kind) {
    case "question": {
      const items = state.questions ?? [];
      return {
        ...needsYou(
          "the run stopped on a product question",
          items.length
            ? `Answer the question${items.length === 1 ? "" : "s"} below, then re-run.`
            : "Answer the question in the details below, then re-run.",
        ),
        items,
      };
    }
    case "blocked": {
      const blocker = blockerOf(state);
      return {
        ...needsYou(
          "the run stopped on a blocker it could not resolve",
          blocker
            ? "Resolve the blocker below, then re-run."
            : "Read the blocker in the details below, resolve it, then re-run.",
        ),
        items: blocker ? [blocker] : [],
      };
    }
    case "unresolved-findings": {
      const { findings, criteria, prReview } = readReview(state);
      const items = unresolvedLines({ findings, criteria, prReview }).map(
        withoutMarker,
      );
      return {
        ...needsYou(
          "the review left problems unresolved",
          items.length
            ? "Resolve the review items below."
            : "Resolve the findings under Check before merging on the pull request.",
        ),
        items,
      };
    }
    case "invalid-pr-title":
      return needsYou(
        "the target's commit-msg hook rejected the pull request title",
        "Re-run the task.",
      );
    case "invalid-pr-text":
      return needsYou(
        "the pull request text was missing or unusable",
        "Re-run the task.",
      );
    default:
      return needsYou("the run stopped", "Open the details below.");
  }
}

const CHECKS_NAMED = 6;
const CHECK_COMMAND_LIMIT = 80;

// The commands the run was configured with, as code spans on one line. `executionConfig.checkCommands` is written by
// run-execution.ts (the `checks` of `.factory.json`, one string per check); the full list is in the Verified facts
// (verified-facts.ts). A run saved before the list was kept names none.
function configuredChecks(state: HumanSummaryState) {
  const commands = state.executionConfig?.checkCommands;
  if (!Array.isArray(commands)) return "";
  const named = commands.filter(
    (command): command is string =>
      typeof command === "string" && command.trim() !== "",
  );
  if (named.length !== commands.length || named.length === 0) return "";
  const shown = named.slice(0, CHECKS_NAMED).map((command) => {
    // By code point, so a cut never splits a surrogate pair.
    const characters = Array.from(inertLine(command).trim());
    return codeSpan(
      characters.length > CHECK_COMMAND_LIMIT
        ? `${characters.slice(0, CHECK_COMMAND_LIMIT - 1).join("")}…`
        : characters.join(""),
    );
  });
  const more = named.length - shown.length;
  return ` (${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""})`;
}

function checksText(state: HumanSummaryState) {
  const check = state.checkAttempts?.at(-1);
  if (!check) return "Checks not run";
  // The signal is what ended a check that a stopped run records as an error, unless the check reached its limit.
  if (state.stopSignal && check.result === "error" && !lastCheckTimeout(state))
    return "Checks interrupted";
  return check.result === "passed"
    ? `Factory checks passed${configuredChecks(state)}`
    : `Checks ${check.result}`;
}

function reviewText(state: HumanSummaryState) {
  if (readRunOutcome(state).status === "human-review" && state.unreadableReview)
    return "Review: unreadable";
  const review = readReview(state);
  if (!review.saved) return "Review: none";
  const fixes = review.findings.filter(
    (finding) => finding.disposition === "fixed",
  ).length;
  const { needsAction, processFlags } = checkBeforeMergingParts(review);
  const flags = processFlags.length;
  return `Review: ${fixes} fix${fixes === 1 ? "" : "es"}, ${needsAction.length} to check before merging${flags ? `, ${flags} process flag${flags === 1 ? "" : "s"}` : ""}`;
}

/** The four summary lines and, where applicable, the items that need the owner's attention. */
export function humanSummaryLines(
  state: HumanSummaryState,
  env: Record<string, string | undefined>,
  attention = false,
) {
  // Publication needing attention has its own neutral wording: the saved error is not shown above the details.
  const {
    outcome,
    action,
    items = [],
  }: Ending = attention
    ? needsYou(
        "publication needs operator attention",
        "See the Actions job summary for the outcome and next steps.",
      )
    : outcomeAndAction(state);
  const pullRequest = state.publication?.pullRequest;
  const summary = summaryLines(
    outcome,
    action,
    [
      pullRequest
        ? `PR: ${pullRequest.url ?? `#${pullRequest.number}`}`
        : "PR: none",
      `Actions run: ${actionsRunUrl(env) ?? "none"}`,
    ],
    `${checksText(state)} · ${reviewText(state)}${reviewHadNoSource(state) ? ` · ${NO_SOURCE_ISSUE_SUMMARY}` : ""}`,
  );
  if (items.length === 0) return summary;
  const more = items.length - 3;
  return [
    ...summary,
    "",
    ...items.slice(0, 3).map((item) => `- ${plainCommentLine(item, 298)}`),
    ...(more > 0 ? ["", `${more} more in the details.`] : []),
  ];
}

/** The summary lines every run comment opens with. Explore passes no checks line: it runs none. */
function summaryLines(
  outcome: string,
  action: string,
  links: string[],
  checksAndReview?: string,
) {
  return [
    `**Outcome:** ${outcome}`,
    `**Your action:** ${action}`,
    `**Links:** ${links.join(" · ")}`,
    ...(checksAndReview ? [`**Checks and review:** ${checksAndReview}`] : []),
  ];
}

const EXPLORE_VERDICT_SUMMARY: Record<
  string,
  { outcome: string; action: string }
> = {
  "easy-call": {
    outcome: "✅ Easy call: the answer is below",
    action:
      "Read the answer below, then label the issue for implementation if you agree.",
  },
  "needs-decision": needsYou(
    "the issue needs a decision",
    "Answer the questions below, then label the issue for implementation.",
  ),
  "needs-info": needsYou(
    "the issue needs more information",
    "Answer the questions below, then re-run Explore.",
  ),
  blocked: needsYou(
    "the issue is blocked",
    "Read what blocks it below, resolve it, then re-run Explore.",
  ),
  resolved: {
    outcome: "✅ Already resolved",
    action: "Nothing: the answer is below. Close the issue if you agree.",
  },
  stale: {
    outcome: "✅ Stale: no longer applies",
    action: "Nothing: the answer is below. Close the issue if you agree.",
  },
  "needs-a-human": needsYou(
    "the issue needs a decision",
    "Answer the questions below, then label the issue for implementation.",
  ),
};

/** What an ended Explore run's comment says: its outcome as plain words, and what the owner does next. A partial
 * report or a run with no report ended at the deadline; an architecture review has no verdict. */
export function exploreOutcomeAndAction(
  end: "deadline" | "architecture-review" | { verdict: string },
) {
  if (end === "deadline")
    return {
      outcome: "⏱ Timed out",
      action: "Read what was found below, then re-run Explore or narrow it.",
    };
  if (end === "architecture-review")
    return {
      outcome: "✅ Architecture review done",
      action: "Read the candidates below, then file the ones worth pursuing.",
    };
  return (
    EXPLORE_VERDICT_SUMMARY[end.verdict] ??
    needsYou("the run ended", "Read the answer below.")
  );
}

/** An Explore comment's summary lines: the same shape and wording as `humanSummaryLines`, from the same builder. */
export function exploreSummaryLines(
  end: Parameters<typeof exploreOutcomeAndAction>[0],
  env: Record<string, string | undefined>,
) {
  const { outcome, action } = exploreOutcomeAndAction(end);
  return summaryLines(outcome, action, [
    `Actions run: ${actionsRunUrl(env) ?? "none"}`,
  ]);
}
