// The two steps that put a run's work in front of people: publishing the draft pull request, and the final review
// that ends the run (or marks the pull request ready). Each is a factory `runTask` calls where its closure was
// defined, after the saved run is loaded.
import { persist } from "./run-persistence.ts";
import { finish } from "./run-outcome.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import {
  publicationBranch,
  publishDraftPullRequest,
  completeReview,
} from "./publication.ts";
import { publicationIntent } from "./recovery-classification.ts";

type CompleteArgs = Parameters<typeof completeReview>[0];

// What the final review reads of the review phase's result; the other fields pass through.
interface ReviewResult {
  result: string;
  reviewedHead?: string;
  head?: string;
  questions?: string[];
  blocker?: string;
  findings?: string[];
  prBody?: string;
  prTextError?: string;
}

interface FinalReviewScope {
  state: SavedRun;
  statePath: string;
  phase: (name: string, context?: object) => Promise<ReviewResult>;
  // The ended run when the checks end it, otherwise undefined.
  finalChecks: (request: { covered: boolean }) => Promise<SavedRun | undefined>;
  publication: unknown;
  task: { id: string };
}

// What `publish` reads of the publication writers; it only runs for a run that has them.
interface PublicationWriters {
  base?: string;
  tracker?: unknown;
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

export function makeFinalReview({
  state,
  statePath,
  phase,
  finalChecks,
  publication,
  task,
}: FinalReviewScope) {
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
    if (
      review.reviewedHead !== undefined &&
      review.reviewedHead !== publishedHead
    ) {
      throw new Error("Review identity does not match the published head");
    }
    if (!["reviewed", "question", "blocked"].includes(review.result)) {
      throw new Error(`Unsupported final review result: ${review.result}`);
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
    state.unpushedReviewCommit = reviewerCommit ? reviewerHead : undefined;
    // A question needs a human decision; a blocked reviewer could not finish (an unresolved correctness finding, a
    // material criterion it could not verify) and names what stopped it. Neither is published.
    if (review.result === "question" || review.result === "blocked") {
      if (review.head && !localQuestionOnReviewedHead)
        state.currentHead = review.head;
      await persist(statePath, state);
      return await finish(statePath, state, "needs-human", {
        ...(review.result === "blocked"
          ? { reasonKind: "blocked", blocker: review.blocker }
          : { reasonKind: "question", questions: review.questions }),
        ...(!publish ? { findings: review.findings ?? [] } : {}),
      });
    }
    if (reviewerCommit && publish) {
      if (review.prTextError || !review.prBody) {
        state.currentHead = reviewerHead;
        await persist(statePath, state);
        return await finish(statePath, state, "needs-human", {
          reasonKind: "invalid-pr-text",
          reasonPhase: "review",
          reason: review.prTextError
            ? `Review commit changed the pull request but returned invalid PR body: ${review.prTextError}`
            : "Review commit changed the pull request but omitted prBody; provide an updated pull request body before publication",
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
      covered: state.currentHead === publishedHead,
    });
    if (ended) return ended;

    if (!publish) {
      return await finish(statePath, state, "human-review", { findings: [] });
    }
    const completed = await completeReview({
      publication: publication as CompleteArgs["publication"],
      task,
      state: state as CompleteArgs["state"],
      onPush: () => clearUnpushedReviewCommit(statePath, state),
      onPost: async () => {
        state.reviewCommentPosted = true;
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
    return await finish(statePath, state, "human-review", { findings: [] });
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
          "The publication branch or base differs from the saved destination; inspect the saved run"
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
