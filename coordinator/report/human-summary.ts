// The ended-run report's fixed human summary: four lines, always in this order (Outcome, Your action, Links, Checks and
// review), above every collapsed section. Read from the saved run, never from the model's text, so nothing a model
// wrote can reach the lines above the first collapse. Private to `coordinator/report.ts`.
import type { AuditFlag } from "../review-audit.ts";
import { type FaultKind, type ReasonKind } from "../reason-kind.ts";
import { readRunOutcome } from "../run-outcome-read.ts";
import type { ReviewCriterion, ReviewFinding } from "../review-findings.ts";
import {
  reviewOutcome,
  savedReviewGate,
  type SavedReviewGate,
} from "../review-gate.ts";
import {
  NO_SOURCE_ISSUE_SUMMARY,
  reviewHadNoSource,
} from "../review-no-source.ts";
import { WORKFLOW_FILES_NEED_HUMAN } from "../workflow-files-need-human.ts";

/** The fields of the ended run the summary reads. */
export interface HumanSummaryState {
  status?: string;
  reasonKind?: ReasonKind | FaultKind | null;
  failedStage?: string;
  publicationRecovered?: boolean;
  hookBypass?: { detected?: boolean } | null;
  setupFailure?: unknown;
  reviewFindings?: ReviewFinding[] | null;
  reviewPrReview?: boolean;
  reviewCriteria?: ReviewCriterion[] | null;
  reviewAuditFlags?: AuditFlag[] | null;
  reviewGate?: SavedReviewGate | null;
  pullRequestReview?: unknown;
  sourceAssociation?: unknown;
  checkAttempts?: { result: string }[];
  publication?: {
    pullRequest?: { url?: string; number?: number } | null;
  } | null;
  unreadableReview?: unknown;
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

function outcomeAndAction(state: HumanSummaryState) {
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
      return {
        outcome: "✅ Ready for review",
        action: hasPullRequest
          ? "Review the pull request and merge it, or send it back."
          : "Review the result.",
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
      if (outcome.stopCode === "timeout")
        return {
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

function needsHuman(state: HumanSummaryState) {
  if (state.hookBypass?.detected)
    return needsYou(
      "a hook bypass was detected",
      "Judge the commits the run made, then re-run or discard them.",
    );
  switch (state.reasonKind ?? "question") {
    case "question":
      return needsYou(
        "the run stopped on a product question",
        "Answer the question in the details below, then re-run.",
      );
    case "blocked":
      return needsYou(
        "the run stopped on a blocker it could not resolve",
        "Read the blocker in the details below, resolve it, then re-run.",
      );
    case "unresolved-findings":
      return needsYou(
        "the review left problems unresolved",
        "Resolve the findings under Check before merging on the pull request.",
      );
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

function checksText(state: HumanSummaryState) {
  const check = state.checkAttempts?.at(-1);
  if (!check) return "Checks not run";
  return check.result === "passed" ? "Checks passed" : `Checks ${check.result}`;
}

function reviewText(state: HumanSummaryState) {
  if (readRunOutcome(state).status === "human-review" && state.unreadableReview)
    return "Review: unreadable";
  if (!state.reviewFindings && !state.reviewCriteria) return "Review: none";
  const review = {
    findings: state.reviewFindings ?? [],
    criteria: state.reviewCriteria ?? [],
    auditFlags: state.reviewAuditFlags ?? [],
  };
  const fixes = review.findings.filter(
    (finding) => finding.disposition === "fixed",
  ).length;
  const prReview = state.reviewPrReview === true;
  const outcome = reviewOutcome({
    ...review,
    testFileCheck: savedReviewGate(state.reviewGate)?.testFileCheck,
    prReview,
  });
  // Downgraded and unnamed-barrier criteria are inferred, so the deferred count holds them; the other flags add a
  // line of their own to the review comment, and count here so the number is never 0 while a flag shows.
  // A pull request review lists each finding it did not fix, whatever it is called there.
  const toCheck = prReview
    ? review.findings.length - fixes
    : outcome.unresolvedFindings.length +
      outcome.unmetCriteria.length +
      outcome.declinedFindings.length +
      outcome.deferredCriteria.length +
      outcome.auditFlags.length +
      (outcome.allInferred ? 1 : 0) +
      (outcome.testFileCheck === "unread" ||
      outcome.testFileCheck === "unlisted"
        ? 1
        : 0);
  return `Review: ${fixes} fix${fixes === 1 ? "" : "es"}, ${toCheck} to check before merging`;
}

/** The four summary lines, in their fixed order. */
export function humanSummaryLines(
  state: HumanSummaryState,
  env: Record<string, string | undefined>,
  attention = false,
) {
  // Publication needing attention has its own neutral wording: the saved error is not shown above the details.
  const { outcome, action } = attention
    ? needsYou(
        "publication needs operator attention",
        "See the Actions job summary for the outcome and next steps.",
      )
    : outcomeAndAction(state);
  const pullRequest = state.publication?.pullRequest;
  return summaryLines(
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
