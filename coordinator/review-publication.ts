// The two steps that put a run's work in front of people: publishing the draft pull request, and the final review
// that ends the run (or marks the pull request ready). Each is a factory `runTask` calls where its closure was
// defined, after the saved run is loaded.
import { publishedPullRequestNumber } from "./activity.ts";
import { persist } from "./run-persistence.ts";
import { finish, humanStop } from "./run-outcome.ts";
import type { ReviewResult } from "./phase-result.ts";
import type { PhaseCall } from "./phase-execution-types.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import {
  publicationBranch,
  publishDraftPullRequest,
  completeReview,
  type ChangedFile,
} from "./publication.ts";
import type { TitleCheck } from "./invalid-pr-title.ts";
import { readKeptScreenshots } from "./saved-review.ts";
import { reviewOutcome } from "./review-gate.ts";
import type { RescueGit } from "./unpushed-commits.ts";
import { publicationIntent } from "./recovery-classification.ts";
import { stopSignalOf } from "./run-abort.ts";

// The end of a review the gate held: the findings and counts are already in the run record.
const UNRESOLVED_FINDINGS = { reasonKind: "unresolved-findings" } as const;

type CompleteArgs = Parameters<typeof completeReview>[0];

interface FinalReviewScope {
  state: SavedRun;
  statePath: string;
  signal?: AbortSignal;
  phase: PhaseCall;
  // The ended run when the checks end it, otherwise undefined.
  finalChecks: (request: { covered: boolean }) => Promise<SavedRun | undefined>;
  // The fix head the pull request review's own checks and the hook gate passed on (ADR 0019), so the final checks do not
  // run it again.
  fixHeadPassed: () => string | undefined;
  publication: unknown;
  task: { id: string };
}

// What `publish` reads of the publication writers; it only runs for a run that has them.
interface PublicationWriters {
  base?: string;
  tracker?: unknown;
  checkTitle?: TitleCheck;
  git: RescueGit & {
    retainCommit?: (request: {
      runRepository: unknown;
      commit: string;
    }) => Promise<unknown>;
  };
}

// What the final review reads of the publication writers to learn what the reviewer changed.
interface ReviewDiffWriters {
  git?: {
    changedFiles?: (request: {
      startingCommit: string;
      commit: string;
      runRepository?: unknown;
    }) => Promise<ChangedFile[]>;
    isAncestor?: (request: {
      ancestor: string;
      commit: string;
      runRepository?: unknown;
    }) => Promise<boolean>;
    hasMerge?: (request: {
      ancestor: string;
      commit: string;
      runRepository?: unknown;
    }) => Promise<boolean>;
  };
}

interface PublishScope {
  state: SavedRun;
  statePath: string;
  signal?: AbortSignal;
  publication: PublicationWriters | undefined;
  resumePublication: boolean;
  task: { id: string };
  /** Called once the draft pull request is saved: the label that says the factory is working on it goes on. */
  pullRequestOpened?: (number: number) => unknown;
}

// The start of a publication, saved before the publication pushes anything (a task branch reservation is earlier);
// the retained ref is added once it exists.
type PublicationStarted = {
  type: string;
  commit: string;
  branch: string;
  base: string;
  at: string;
  retainedRef?: unknown;
};

export function makeFinalReview({
  state,
  statePath,
  signal,
  phase,
  finalChecks,
  fixHeadPassed,
  publication,
  task,
}: FinalReviewScope) {
  // What the reviewer's commit changed, for the handoff tier's reason. A diff that cannot be read is left unsaved: the
  // reason then stays plain and the run goes on. So is the diff of a commit that does not build on the reviewed head
  // (the reviewer amended or reset): it would count the implementer's changes as the reviewer's. So is the diff of a
  // range that holds a merge: it would count what the merge brought in.
  const saveReviewerChange = async (head: string, resultHead: string) => {
    const git = (publication as ReviewDiffWriters | undefined)?.git;
    if (!git?.changedFiles || !git.isAncestor || !git.hasMerge) return;
    try {
      const range = {
        ancestor: head,
        commit: resultHead,
        runRepository: state.runRepository,
      };
      if (!(await git.isAncestor(range)) || (await git.hasMerge(range))) return;
      const files = await git.changedFiles({
        startingCommit: head,
        commit: resultHead,
        runRepository: state.runRepository,
      });
      state.reviewerChanges = [
        ...((state.reviewerChanges as unknown[] | undefined) ?? []),
        { head, resultHead, files },
      ];
    } catch {
      // Unreadable: the reason says only that the reviewer committed.
    }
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
    // A signal that arrived during publication stops the run before the review is recorded as begun, so a new request
    // still resumes the publication.
    if (!review && stopSignalOf(signal?.reason)) signal?.throwIfAborted();
    review ??= await phase("review", { head: publishedHead });
    // `normalizeReview` already rejected a `reviewed` result with no reviewed head; only a question or blocked may lack one.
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
    if (reviewerCommit) await saveReviewerChange(publishedHead, reviewerHead);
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
        state.currentHead === fixHeadPassed(),
    });
    if (ended) return ended;

    // The gate: a required finding left unresolved or a criterion left unmet keeps the pull request a draft.
    const held = review.result === "reviewed" && reviewOutcome(review).held;
    const end = () =>
      held
        ? finish(statePath, state, "needs-human", UNRESOLVED_FINDINGS)
        : finish(statePath, state, "human-review", { findings: [] });
    if (!publish) return await end();
    const { screenshots, screenshotsCommit, unmetNote, beforeNote } =
      readKeptScreenshots(state);
    const completed = await completeReview({
      publication: publication as CompleteArgs["publication"],
      task,
      state: state as CompleteArgs["state"],
      ...pushCallbacks(statePath, state, signal),
      screenshots,
      screenshotsCommit,
      unmetNote,
      beforeNote,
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
  pullRequestOpened,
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
      ...pushCallbacks(statePath, state, signal),
    });
    state.events.push({
      type: "draft-pull-request-published",
      ...state.publication,
      at: new Date().toISOString(),
    });
    await persist(statePath, state);
    const number = publishedPullRequestNumber(state);
    if (number !== undefined) await pullRequestOpened?.(number);
  };
  return { publish };
}

// The two push callbacks of a publication. Validation cannot be cancelled, so a stop that arrived during it is caught
// immediately before the push; a push that has begun is not interrupted, and a publication with nothing to push goes on.
function pushCallbacks(
  statePath: string,
  state: SavedRun,
  signal: AbortSignal | undefined,
) {
  return {
    beforePush: () => signal?.throwIfAborted(),
    onPush: () => clearUnpushedReviewCommit(statePath, state),
  };
}

async function clearUnpushedReviewCommit(statePath: string, state: SavedRun) {
  // At transport entry the outcome may become uncertain. A matching remote already has the commit.
  if (!state.unpushedReviewCommit) return;
  state.unpushedReviewCommit = undefined;
  await persist(statePath, state);
}
