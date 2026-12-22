// Posting the review comments of a run on its pull request: the three factory markers they are deduplicated by, the
// final-checks notice, the unparsed-review comment (both never throw), and completing the review (lease, edit,
// comment, mark ready). Private to `coordinator/publication.ts`, which re-exports these.
import { fenceFor, neutralizeMarkers } from "../markers.ts";
import {
  publishDraftPullRequest,
  reviewedPullRequestBody,
} from "./pull-request.ts";
import type { Publication, PublishState, PullRequest } from "./pull-request.ts";
import type { ReportTarget } from "../report.ts";
import { repairedBody } from "./pull-request-body.ts";
import {
  existingReviewScreenshotsBlock,
  withReviewScreenshotsBlock,
  type ReviewScreenshots,
} from "./review-screenshots-block.ts";
import { buildReviewCommentBody } from "../review-comment-body.ts";
import { errorMessageText } from "../error-output.ts";
import {
  inlineFailureLine,
  postInlineFindings,
  type InlineReviewTracker,
} from "./inline-review.ts";

interface ReviewComment {
  id?: number | string | null;
  bodyPresent?: boolean;
}

/**
 * The tracker a review comment is posted through. It receives the pull request the run recorded, as recorded.
 */
interface CommentTracker {
  postReviewComment: (request: {
    pullRequest: PullRequest;
    marker: string;
    body: string;
  }) => Promise<ReviewComment | null | undefined>;
}

interface ReviewTracker extends CommentTracker, InlineReviewTracker {
  markReady: (request: {
    pullRequest: PullRequest | null | undefined;
  }) => Promise<PullRequest | null | undefined>;
  // The live pull request, read again just before the body is written.
  getPullRequest?: (request: {
    number: number;
  }) => Promise<{ body?: string | null } | null | undefined>;
  updatePullRequest?: (request: {
    pullRequest: PullRequest;
    body: string;
  }) => Promise<unknown>;
  // Converts a ready pull request back to a draft (idempotent); needed only when the gate holds a ready one.
  markDraft?: (request: {
    pullRequest: PullRequest;
  }) => Promise<PullRequest | null | undefined>;
}

interface ReviewCommentState {
  status?: string;
  failedStage?: string;
  publication?: { pullRequest?: PullRequest | null };
  report?: { commentId?: number | string } | null;
}

type ReviewState = PublishState &
  Parameters<typeof buildReviewCommentBody>[0]["state"] & {
    prEditRequired?: boolean;
    pullRequestReview?: { factoryOwned?: boolean } | null;
    reviewFixedPaths?: string[];
    // The evidence rung the reviewer reported for its screenshots (unvalidated saved state).
    reviewScreenshotEvidence?: unknown;
  };

interface ReviewedPublication {
  branch?: string;
  commit: string;
  startingCommit?: string;
  pullRequest: PullRequest;
}

// The text of a pull request body before its coordinator-owned footer.
function bodyText(body: string | undefined) {
  if (body === undefined) return "";
  const marker = body.search(/<!--[ \t]*software-factory-run:/iu);
  return (marker < 0 ? body : body.slice(0, marker)).trimEnd();
}

export function reviewMarker(taskId: string) {
  return `<!-- software-factory-review:${taskId} -->`;
}

export function checksFailedMarker(taskId: string) {
  return `<!-- software-factory-checks-failed:${taskId} -->`;
}

// Best-effort notice on the pull request that the final checks did not pass after review. It posts only
// for a final-checks `checks-failed` end whose run published through a tracker and has a pull request, and
// the comment is deduplicated by a run-scoped marker, so a repeated call adds nothing. Its text is fixed:
// no model output. It never throws and never changes the run: a failed lookup or write comes back as
// `{ status: "failed", error }` for the caller to record.
//   -> { status: "skipped" } | { status: "posted", commentId } | { status: "failed", error }
export async function notifyFinalChecksFailed({
  publication,
  task,
  state,
  reportTarget,
}: {
  publication: { tracker: CommentTracker } | undefined;
  task: { id: string };
  state: ReviewCommentState;
  reportTarget?: ReportTarget;
}) {
  const pullRequest = state.publication?.pullRequest;
  if (
    !publication ||
    state.status !== "checks-failed" ||
    state.failedStage !== "final-checks" ||
    !pullRequest
  ) {
    return { status: "skipped" };
  }
  try {
    const marker = checksFailedMarker(task.id);
    // Only a pull request recorded as draft is said to stay draft; a ready one is left as it was.
    const consequence =
      pullRequest.draft === true
        ? "so this pull request stays draft"
        : "so the review was not completed";
    const comment = await publication.tracker.postReviewComment({
      pullRequest,
      marker,
      body: `${marker}\n\nFinal checks did not pass after review, ${consequence}. ${reportLocation(state, reportTarget)}`,
    });
    return { status: "posted", commentId: comment?.id ?? null };
  } catch (error) {
    return {
      status: "failed",
      error: errorMessageText(error),
    };
  }
}

export function unparsedReviewMarker(taskId: string) {
  return `<!-- software-factory-unparsed-review:${taskId} -->`;
}

// Posts the model's raw, unparsed review on an existing pull request when its result block could not be
// used. `raw` and `error` are untrusted: they appear only in this comment body, fenced and with factory
// markers neutralised, never in a title, body, commit subject or any field the coordinator acts on. The
// comment is deduplicated by a run-scoped marker, so a repeated call adds nothing. Like
// `notifyFinalChecksFailed` it never throws: a failed write comes back as `{ status: "failed", error }`.
//   -> { status: "skipped" } | { status: "posted", commentId } | { status: "failed", error }
export async function postUnparsedReview({
  publication,
  task,
  state,
  reportTarget,
  raw,
  error,
}: {
  publication: { tracker: CommentTracker } | undefined;
  task: { id: string };
  state: ReviewCommentState;
  reportTarget?: ReportTarget;
  raw: string;
  error: unknown;
}) {
  const pullRequest = state.publication?.pullRequest;
  if (!publication || !pullRequest) return { status: "skipped" };
  try {
    const marker = unparsedReviewMarker(task.id);
    const text = neutralizeMarkers(raw);
    const fence = fenceFor(text);
    const comment = await publication.tracker.postReviewComment({
      pullRequest,
      marker,
      body: [
        marker,
        "",
        "The review result could not be read, so this is the model's unparsed output, posted as it was written. Nothing in it was used.",
        "",
        `Error: ${neutralizeMarkers(String(error))}`,
        "",
        reportLocation(state, reportTarget),
        "",
        `${fence}text unparsed model output`,
        text,
        fence,
        "",
      ].join("\n"),
    });
    return { status: "posted", commentId: comment?.id ?? null };
  } catch (caught) {
    return {
      status: "failed",
      error: errorMessageText(caught),
    };
  }
}

// The run report comment when its URL is known, else the report target (qualified, so a report in another
// repository is not mistaken for one here).
function reportLocation(
  state: ReviewCommentState,
  reportTarget: ReportTarget | undefined,
) {
  const { repo, issue } =
    reportTarget && !("local" in reportTarget) ? reportTarget : {};
  if (issue === undefined) return "See the run report for details.";
  const target = repo ? `${repo}#${issue}` : `#${issue}`;
  if (state.report?.commentId && repo) {
    return `See the run report: https://github.com/${repo}/issues/${issue}#issuecomment-${state.report.commentId}.`;
  }
  return `The run report target is ${target}.`;
}

// A pull request review never rewrites the text (ADR 0019), so only an implement run's text is repaired.
const repairedUnlessReview = (body: string, state: ReviewState) =>
  state.pullRequestReview ? body : repairedBody(body, state);

// Update the reviewed branch under its lease before editing, commenting or marking ready.
export async function completeReview({
  publication,
  task,
  state,
  onPost,
  onPush = undefined as (() => Promise<void>) | undefined,
  screenshots = [],
  screenshotsCommit,
  unmetNote,
  beforeNote,
  hold = false,
}: {
  publication: Publication & { tracker: ReviewTracker };
  task: { id: string };
  state: ReviewState;
  onPost?: (commentId: number | string | null) => Promise<void> | void;
  onPush?: () => Promise<void>;
  // The review's retained screenshots, published to the pull request when the publication can.
  screenshots?: { name: string; path: string }[];
  // The commit the screenshots were taken at, not the head pushed for review: the reviewer may commit fixes after.
  screenshotsCommit?: string;
  // Set when the review owed screenshots and has none (browser-review-runner/visual-evidence.ts).
  unmetNote?: string;
  // Why the screenshots block shows no "before" images, when the diff base could not be served.
  beforeNote?: string;
  // The review left a required finding unresolved or a criterion unmet: the pull request ends a draft. One that was
  // already ready is converted back, unless the factory does not own it.
  hold?: boolean;
}) {
  const { tracker } = publication;
  const priorPublication = state.publication;
  const factoryOwned = state.pullRequestReview?.factoryOwned !== false;
  const headChanged =
    priorPublication !== undefined &&
    state.currentHead !== priorPublication.commit;
  const editRequired =
    factoryOwned && Boolean(state.prEditRequired || headChanged);
  if (editRequired && !tracker.updatePullRequest)
    throw new Error(
      "Publication tracker cannot update the reviewed pull request",
    );
  const convertToDraft =
    hold && factoryOwned && priorPublication?.pullRequest?.draft === false;
  if (convertToDraft && !tracker.markDraft)
    throw new Error(
      "Publication tracker cannot convert the reviewed pull request back to a draft",
    );
  const published = (await publishDraftPullRequest({
    publication,
    task,
    state,
    update: true,
    onPush,
  })) as ReviewedPublication;
  // Record a successful branch push before the subsequent metadata edit can fail.
  state.publication = published;
  // Before the body edit, so the block can name the images; a failure leaves the body untouched.
  const screenshotCommit = screenshotsCommit ?? published.commit;
  const shots = await publishReviewScreenshots(
    publication,
    published.pullRequest,
    screenshotsCommit ? screenshots : [],
    task.id,
    screenshotCommit,
  );
  // A review that published nothing still reads the body: an earlier block stays, its caption saying the head moved.
  const images = Array.isArray(shots) ? shots : [];
  const blockFailed = factoryOwned
    ? await writeReviewBody({
        publication,
        task,
        state,
        published,
        editRequired,
        images,
        screenshotCommit,
        beforeNote,
        publishFailed: shots === "failed",
      })
    : false;
  // Before the comment, so the comment's "stays a draft" is true when it is posted.
  const heldPullRequest = convertToDraft
    ? await tracker.markDraft!({ pullRequest: published.pullRequest })
    : published.pullRequest;
  const marker = reviewMarker(task.id);
  const screenshotText =
    screenshotSection(shots) +
    (blockFailed
      ? "\nThe review screenshots could not be written into the pull request body; they stay in this comment.\n"
      : "");
  // Just before the verdict, so it can report a failure; the run's end never depends on it.
  const inline = await postInlineFindings({
    tracker,
    pullRequest: published.pullRequest,
    commit: published.commit,
    task,
    // A finding on a file the review's fix commits changed may no longer be on the line it names: it stays in the summary.
    findings: state.reviewFindings?.filter(
      ({ path }) => !state.reviewFixedPaths?.includes(path),
    ),
  });
  const body =
    buildReviewCommentBody({ marker, state, published, task, unmetNote }) +
    screenshotText +
    inlineFailureLine(inline);
  const comment = await tracker.postReviewComment({
    pullRequest: published.pullRequest,
    marker,
    body,
  });
  if (comment?.bodyPresent === true) await onPost?.(comment.id ?? null);
  const pullRequest =
    factoryOwned && !hold
      ? await tracker.markReady({ pullRequest: published.pullRequest })
      : (heldPullRequest ?? published.pullRequest);
  return {
    ...published,
    pullRequest,
    review: {
      commit: published.commit,
      commentId: comment?.id ?? null,
      inline,
      ...(hold ? {} : { readyAt: new Date().toISOString() }),
    },
  };
}

// Writes the pull request body of a factory-owned review: the footer when `editRequired`, and the Review screenshots
// block. Resolves to whether the block could not be written; that alone never fails the review, while a failed footer
// edit still throws.
async function writeReviewBody({
  publication,
  task,
  state,
  published,
  editRequired,
  images,
  screenshotCommit,
  beforeNote,
  publishFailed,
}: {
  publication: Publication & { tracker: ReviewTracker };
  task: { id: string };
  state: ReviewState;
  published: ReviewedPublication;
  editRequired: boolean;
  images: { name: string; url: string }[];
  screenshotCommit: string;
  beforeNote: string | undefined;
  // The screenshots could not be published: the body is left as it is, unless the footer needs its edit anyway.
  publishFailed: boolean;
}) {
  const { tracker } = publication;
  if (publishFailed && !editRequired) return false;
  // Read again immediately before writing, so a human's edit during the review is not overwritten.
  let live: string | undefined;
  try {
    const read = await tracker.getPullRequest?.({
      number: published.pullRequest.number as number,
    });
    if (typeof read?.body === "string") live = read.body;
  } catch {
    live = undefined;
  }
  const blockLost = images.length > 0;
  if (!editRequired && live === undefined) return blockLost;
  const footerBody = editRequired
    ? repairedUnlessReview(
        reviewedPullRequestBody({
          // A pull request review never rewrites the text (ADR 0019): only the footer's `Head` is updated.
          prBody:
            typeof state.prBody === "string"
              ? state.prBody
              : bodyText(published.pullRequest.body),
          pullRequest:
            live === undefined
              ? published.pullRequest
              : { ...published.pullRequest, body: live },
          task,
          closes: publication.closes,
          startingCommit: state.startingCommit as string,
          commit: published.commit,
          keepText: Boolean(state.pullRequestReview),
        }),
        state,
      )
    : (live as string);
  const body = withReviewScreenshotsBlock(footerBody, {
    runId: task.id,
    codeCommit: screenshotCommit,
    head: published.commit,
    evidence: evidenceOf(state.reviewScreenshotEvidence),
    images,
    ...(beforeNote ? { beforeNote } : {}),
    ...(live === undefined
      ? {}
      : { previousBlock: existingReviewScreenshotsBlock(live) }),
  });
  const write = () =>
    tracker.updatePullRequest!({ pullRequest: published.pullRequest, body });
  if (editRequired) {
    await write();
    return false;
  }
  if (body === live) return false;
  try {
    if (!tracker.updatePullRequest) return blockLost;
    await write();
    return false;
  } catch {
    return blockLost;
  }
}

// The images of a review, published as links to the commit that holds them: `undefined` when there is nothing to publish
// (no screenshots, no publisher), `"failed"` when publishing failed. Best-effort: the review's outcome never depends on
// it, and a failure carries no git output.
async function publishReviewScreenshots(
  publication: { git?: object },
  pullRequest: PullRequest,
  screenshots: { name: string; path: string }[],
  runId: string,
  codeCommit: string,
): Promise<{ name: string; url: string }[] | "failed" | undefined> {
  if (screenshots.length === 0) return undefined;
  const { publishScreenshots } = publication.git as {
    publishScreenshots?: (request: {
      pullNumber: number | undefined;
      files: { name: string; path: string }[];
      runId: string;
      codeCommit: string;
    }) => Promise<{ urls: string[] }>;
  };
  if (!publishScreenshots) return undefined;
  try {
    const { urls } = await publishScreenshots({
      pullNumber: pullRequest.number,
      files: screenshots,
      runId,
      codeCommit,
    });
    return screenshots.map(({ name }, index) => ({
      name,
      url: urls[index] as string,
    }));
  } catch {
    return "failed";
  }
}

// The comment's screenshot section, shared by the images and the failure sentence.
function screenshotSection(
  shots: Awaited<ReturnType<typeof publishReviewScreenshots>>,
) {
  if (shots === undefined) return "";
  if (shots === "failed")
    return "\nThe browser validation screenshots could not be published; they stay in the run's evidence on the factory host.\n";
  const images = shots.map(({ name, url }) => `![${name}](${url})`);
  return `\n### Browser validation screenshots\n\n${images.join("\n\n")}\n`;
}

// The evidence rung the reviewer reported; a missing or invalid one is the fixture route.
function evidenceOf(value: unknown): ReviewScreenshots["evidence"] {
  const { rung, reason } = (
    typeof value === "object" && value !== null ? value : {}
  ) as { rung?: unknown; reason?: unknown };
  if (rung === "isolated-render") return { rung };
  if (rung === "stated-gap")
    return {
      rung,
      ...(typeof reason === "string" && reason.trim() ? { reason } : {}),
    };
  return { rung: "fixture-route" };
}
