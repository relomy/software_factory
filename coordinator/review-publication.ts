// The two steps that put a run's work in front of people: publishing the draft pull request, and the final review
// that ends the run (or marks the pull request ready). Each is a factory `runTask` calls where its closure was
// defined, after the saved run is loaded.
import { persist } from "./run-persistence.ts";
import { finish, humanStop } from "./run-outcome.ts";
import type { ReviewResult } from "./phase-result.ts";
import type { ReviewFinding } from "./review-findings.ts";
import type { PhaseCall } from "./phase-execution-types.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import {
  publicationBranch,
  publishDraftPullRequest,
  completeReview,
} from "./publication.ts";
import type { TitleCheck } from "./invalid-pr-title.ts";
import { reviewGateOf, reviewOutcome } from "./review-gate.ts";
import { publicationIntent } from "./recovery-classification.ts";

// The end of a review the gate held: the findings and counts are already in the run record.
const UNRESOLVED_FINDINGS = { reasonKind: "unresolved-findings" } as const;

type CompleteArgs = Parameters<typeof completeReview>[0];

interface FinalReviewScope {
  state: SavedRun;
  statePath: string;
  phase: PhaseCall;
  // The ended run when the checks end it, otherwise undefined.
  finalChecks: (request: { covered: boolean }) => Promise<SavedRun | undefined>;
  // Whether the checks pass on a commit the pull request review's fix turn made; no correction cycle.
  fixChecks: (head: string) => Promise<boolean>;
  publication: unknown;
  task: { id: string };
}

// What `publish` reads of the publication writers; it only runs for a run that has them.
interface PublicationWriters {
  base?: string;
  tracker?: unknown;
  checkTitle?: TitleCheck;
  git: {
    retainCommit?: (request: {
      runRepository: unknown;
      commit: string;
    }) => Promise<unknown>;
  };
}

interface PublishScope {
  state: SavedRun;
  statePath: string;
  signal?: AbortSignal;
  publication: PublicationWriters | undefined;
  resumePublication: boolean;
  task: { id: string };
}

// The start of a publication, saved before anything is pushed; the retained ref is added once it exists.
type PublicationStarted = {
  type: string;
  commit: string;
  branch: string;
  base: string;
  at: string;
  retainedRef?: unknown;
};

// A finding as it stands once its fix commits are discarded: a fixed one is unresolved again, with the reason.
function unfixed(finding: ReviewFinding): ReviewFinding {
  if (finding.disposition !== "fixed") return finding;
  const { commit: _commit, ...rest } = finding;
  return {
    ...rest,
    disposition: "unresolved",
    reason: "Its fix failed the checks, so the fix commits were discarded.",
  };
}

export function makeFinalReview({
  state,
  statePath,
  phase,
  finalChecks,
  fixChecks,
  publication,
  task,
}: FinalReviewScope) {
  // A pull request review's fix commits (ADR 0019): checked on their own, with no correction cycle. When the checks fail
  // on them they are discarded, nothing is pushed, and every finding stands unresolved.
  // The fix head the checks and the hook gate already passed on, so the final checks do not run them again.
  let fixesChecked: string | undefined;
  const keepPassingFixes = async (
    review: Extract<ReviewResult, { result: "reviewed" }>,
    publishedHead: string,
  ) => {
    if (!review.head || review.head === publishedHead) return review;
    if (await fixChecks(review.head)) {
      fixesChecked = review.head;
      return review;
    }
    state.events.push({
      type: "review-fixes-discarded",
      head: review.head,
      reason: "checks-failed",
      at: new Date().toISOString(),
    });
    const unfixedReview = {
      ...review,
      head: publishedHead,
      findings: (review.findings ?? []).map(unfixed),
    };
    state.reviewFindings = [...unfixedReview.findings];
    state.reviewGate = reviewGateOf(
      unfixedReview,
      (state.reviewGate as { repairs?: number | null } | undefined)?.repairs ??
        0,
    );
    delete state.reviewFixedPaths;
    await persist(statePath, state);
    return unfixedReview;
  };

  // Final review: a fresh reviewer may edit and commit (never push). The coordinator re-checks the exact
  // reviewer-modified commit, allows corrections within the existing budget and deadline, then performs
  // the guarded update, review comment, and ready transition.
  const finalReview = async ({
    review,
    publishedHead = state.currentHead,
    publish = Boolean(publication),
  }: {
    review?: ReviewResult;
    publishedHead?: string;
    publish?: boolean;
  } = {}) => {
    review ??= await phase("review", { head: publishedHead });
    // A missing reviewed head passes here, for every result, though the review phase's type requires one for all but
    // `reviewed`, `blocked` and a question without one. The run flow's review switch throws on a missing reviewed head
    // for those results; whether the two should agree is decided in #789 (③). Until then this stays as it is.
    if (
      review.reviewedHead !== undefined &&
      review.reviewedHead !== publishedHead
    ) {
      throw new Error("Review identity does not match the published head");
    }
    // A new review result fails typecheck here until it is placed in one of the two groups.
    switch (review.result) {
      case "reviewed":
      case "question":
      case "blocked":
        break;
      default: {
        const unhandled: never = review;
        throw new Error(
          `Unsupported final review result: ${(unhandled as { result: string }).result}`,
        );
      }
    }
    // The fix turn's commits are kept only when the checks pass on them.
    if (review.result === "reviewed" && review.prReview)
      review = await keepPassingFixes(review, publishedHead);
    const localQuestionOnReviewedHead =
      !publish &&
      review.result === "question" &&
      review.reviewedHead !== undefined;
    state.reviewedHeads.push({
      head: publishedHead,
      ...(!localQuestionOnReviewedHead && {
        resultHead: review.head ?? publishedHead,
      }),
    });
    const reviewerHead = review.head;
    const reviewerCommit = reviewerHead && reviewerHead !== publishedHead;
    state.unpushedReviewCommit = reviewerCommit ? reviewerHead : undefined;
    // A question needs a human decision; a blocked reviewer could not finish (an unresolved correctness finding, a
    // material criterion it could not verify) and names what stopped it. Neither is published.
    if (review.result === "question" || review.result === "blocked") {
      if (review.head && !localQuestionOnReviewedHead)
        state.currentHead = review.head;
      await persist(statePath, state);
      return await finish(statePath, state, "needs-human", {
        ...humanStop(review),
        ...(!publish ? { findings: [] } : {}),
      });
    }
    if (
      reviewerCommit &&
      publish &&
      !(review.result === "reviewed" && review.prReview)
    ) {
      if (review.prTextError || !review.prBody) {
        state.currentHead = reviewerHead;
        await persist(statePath, state);
        // The reviewer's unusable body is a fault of the factory, not a decision for a human.
        return await finish(statePath, state, "failed", {
          reasonKind: "invalid-pr-text",
          reasonPhase: "review",
          reason: review.prTextError
            ? `Review commit changed the pull request but returned invalid PR body: ${review.prTextError}`
            : "Review commit changed the pull request but omitted prSummary, prEvidence and prMergeDanger; provide updated pull request text before publication",
        });
      }
    }
    if (review.prBody) {
      state.prEditRequired = review.prBody !== state.prBody;
      state.prBody = review.prBody;
    }
    state.currentHead = review.head ?? publishedHead;
    await persist(statePath, state);

    // Checks cover one exact commit: an unchanged head is already covered by the passing pre-review run.
    const ended = await finalChecks({
      covered:
        state.currentHead === publishedHead ||
        state.currentHead === fixesChecked,
    });
    if (ended) return ended;

    // The gate: a required finding left unresolved or a criterion left unmet keeps the pull request a draft.
    const held = review.result === "reviewed" && reviewOutcome(review).held;
    const end = () =>
      held
        ? finish(statePath, state, "needs-human", UNRESOLVED_FINDINGS)
        : finish(statePath, state, "human-review", { findings: [] });
    if (!publish) return await end();
    const completed = await completeReview({
      publication: publication as CompleteArgs["publication"],
      task,
      state: state as CompleteArgs["state"],
      onPush: () => clearUnpushedReviewCommit(statePath, state),
      screenshots:
        (state.reviewScreenshots as
          | { name: string; path: string }[]
          | undefined) ?? [],
      unmetNote: state.unmetVisualEvidenceNote,
      hold: held,
      onPost: async (commentId) => {
        state.reviewCommentId = commentId;
        await persist(statePath, state);
      },
    });
    state.publication = completed;
    state.review = completed.review;
    state.events.push({
      type: "review-completed",
      commit: state.currentHead,
      at: new Date().toISOString(),
    });
    await persist(statePath, state);
    return await end();
  };
  return { finalReview };
}

export function makePublish({
  state,
  statePath,
  signal,
  publication,
  resumePublication,
  task,
}: PublishScope) {
  const publish = async () => {
    signal?.throwIfAborted();
    state.currentPhase = "publication";
    const intent: PublicationStarted = {
      type: "publication-started",
      commit: state.currentHead,
      branch: state.publication?.branch ?? publicationBranch(task.id),
      base: publication?.base ?? "main",
      at: new Date().toISOString(),
    };
    if (resumePublication) {
      const saved = publicationIntent(state)!;
      if (
        (saved.branch && saved.branch !== intent.branch) ||
        (saved.base && saved.base !== intent.base)
      )
        throw new Error(
          "The publication branch or base differs from the saved destination; inspect the saved run",
        );
    }
    state.events.push(intent);
    await persist(statePath, state);
    if (state.runRepository && publication?.git.retainCommit) {
      intent.retainedRef = await publication.git.retainCommit({
        runRepository: state.runRepository,
        commit: state.currentHead,
      });
      await persist(statePath, state);
    }
    state.publication = await publishDraftPullRequest({
      publication: publication as Parameters<
        typeof publishDraftPullRequest
      >[0]["publication"],
      task,
      state,
      recovery: resumePublication,
      onPush: () => clearUnpushedReviewCommit(statePath, state),
    });
    state.events.push({
      type: "draft-pull-request-published",
      ...state.publication,
      at: new Date().toISOString(),
    });
    await persist(statePath, state);
  };
  return { publish };
}

async function clearUnpushedReviewCommit(statePath: string, state: SavedRun) {
  // At transport entry the outcome may become uncertain. A matching remote already has the commit.
  if (!state.unpushedReviewCommit) return;
  state.unpushedReviewCommit = undefined;
  await persist(statePath, state);
}
