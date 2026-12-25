// Review admission: what `review --pr` and `--review-pr` check and read before a review run starts (the saved run record, the pull request's head, the commands at its target branch's tip). Hides where the pull request, writers and commands come from.
import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describeSourceIssue } from "./activity.ts";
import type { FetchIssue } from "./cli-dependencies.ts";
import { parseOptions, type RunOptions } from "./cli-options.ts";
import { defaultStateDirectory } from "./engine.ts";
import {
  ensureCommitAvailable,
  loadConfig,
  type Commands,
  type HostAccess,
  type Writers,
} from "./execution-inputs.ts";
import { repositorySlug } from "./host-git.ts";
import type { IssueImages } from "./issue-images.ts";
import { firstClosingReference } from "./issue-references.ts";
import {
  NO_SOURCE_ISSUE_NOTICE,
  unusableSourceNotice,
} from "./review-no-source.ts";
import { inputsDirectoryOf } from "./run-storage-directory.ts";
import { resolveReviewComparison } from "./review-comparison.ts";
import {
  newReviewTaskId,
  parseReviewArguments,
  prepareReviewRequest,
  ReviewRefusal,
  reviewTask,
} from "./review-request.ts";
import type { ConversationLocker } from "./request-lock.ts";
import {
  trustPolicyOf,
  UntrustedAuthorError,
  type TrustPolicy,
} from "./trusted-text.ts";

import type { BodyAsOfHead } from "./pull-request-body-history.ts";

type Provenance = Awaited<ReturnType<typeof prepareReviewRequest>>;

// The writers' tracker is typed by what every run needs of it (a locker); a review also reads the pull request.
const reviewTracker = (writers: Writers) =>
  writers.tracker as ConversationLocker &
    Parameters<typeof prepareReviewRequest>[0]["tracker"];

// What a replay reads of the pull request: no tracker write method (`review-replay-reader.ts`).
export type CreatePullRequestReader = (options: {
  repositoryPath: string;
}) => Promise<
  Parameters<typeof prepareReviewRequest>[0]["tracker"] & {
    getPullRequestBodyAsOfHead?: (request: {
      number: number;
      head: string;
    }) => Promise<BodyAsOfHead>;
  }
>;

export type CreateWriters = (options: {
  repositoryPath: string;
  issue?: number;
  diagnosticsDirectory: string;
  closesIssue?: number;
}) => Promise<Writers>;

interface RunTask {
  id: string;
  input: { head?: string };
}

// `review --pr`: validates the request against the saved run record, then hands the existing review path a fresh task
// with the saved association as its source issue. Everything here is a read; a refusal throws before any lease.
export async function prepareReview(
  args: string[],
  {
    createWriters,
    createPullRequestReader,
    trust,
    fetchIssue,
  }: {
    createWriters: CreateWriters;
    createPullRequestReader: CreatePullRequestReader;
    /** Who is trusted besides owners and collaborators, for a replay, which has no writer identity. */
    trust: () => Promise<TrustPolicy>;
    fetchIssue: FetchIssue;
  },
) {
  const { pullRequest, runArguments, replay, head, actionsRun } =
    parseReviewArguments(args);
  const options = parseOptions([
    ...runArguments,
    "--review-pr",
    String(pullRequest),
  ]);
  if (actionsRun !== undefined) options.actionsRun = actionsRun;
  if (replay) {
    options.replay = true;
    if (head !== undefined) options.replayHead = head;
  }
  if (!options.repositoryPath) throw new Error("review requires --repo");
  // A replay writes a run record and a lease: never into the canonical state directory.
  if (replay && !options.stateDir)
    throw new Error(
      "review --replay requires --state-dir (a throwaway directory; a replay never uses the canonical one)",
    );
  const repositoryPath = resolve(options.repositoryPath);
  const stateDirectory = options.stateDir
    ? resolve(options.stateDir)
    : defaultStateDirectory();
  const taskId = newReviewTaskId(pullRequest);
  // A replay holds no writers: it reads the pull request through a reader with no write method.
  const writers = replay
    ? undefined
    : await createWriters({
        repositoryPath,
        issue: pullRequest,
        diagnosticsDirectory: resolve(stateDirectory, "diagnostics", taskId),
        closesIssue: undefined,
      });
  const reader = writers
    ? undefined
    : await createPullRequestReader({ repositoryPath });
  const tracker = writers ? reviewTracker(writers) : reader;
  if (!tracker) throw new Error("a review has neither writers nor a reader");
  const provenance = await prepareReviewRequest({
    pullRequest,
    taskId,
    tracker,
    repository: repositorySlugOrUndefined(repositoryPath),
    stateDirectory,
    trust: writers ? trustPolicyOf(writers.identity) : await trust(),
    replay,
  });
  if (replay) {
    // The run marker above resolved against today's body, as it always did. What the review reads is the body before
    // the pinned commit, or today's when no commit is pinned.
    let seen: BodyAsOfHead | undefined;
    if (head !== undefined) {
      if (!reader?.getPullRequestBodyAsOfHead)
        throw new Error("a replay pinned to a head cannot read its body");
      seen = await reader.getPullRequestBodyAsOfHead({
        number: pullRequest,
        head,
      });
      provenance.pullRequest = { ...provenance.pullRequest, body: seen.body };
    }
    console.error(`replay pull request body: ${seen?.source ?? "current"}`);
  }
  options.branch = provenance.branch;
  let task = reviewTask({ taskId, pullRequest });
  const repository = repositorySlugOrUndefined(repositoryPath);
  const closing = provenance.source
    ? undefined
    : resolveSourceIssue(provenance.pullRequest.body, repository);
  const sourceIssue = provenance.source ?? closing;
  const read = sourceIssue
    ? await readSourceIssue(
        fetchIssue,
        sourceIssue,
        Boolean(closing),
        inputsDirectoryOf(stateDirectory, taskId),
      )
    : undefined;
  if (sourceIssue && read && "source" in read) {
    options.sourceIssue = describeSourceIssue(sourceIssue);
    task = {
      ...task,
      title: read.source.title,
      request: read.source.body ?? "",
      input: read.source.images ? { images: read.source.images } : {},
    };
  } else {
    task = {
      ...task,
      request:
        closing && read && "unusable" in read
          ? unusableSourceNotice(closing.issue, read.unusable)
          : NO_SOURCE_ISSUE_NOTICE,
    };
  }
  // A review does not lock the pull request: GitHub refuses the App's own review comment on a locked pull request
  // (HTTP 403), so the trusted-text guard alone covers what the model reads.
  return {
    options,
    request: { task, writers, provenance },
  };
}

// A saved association wins and the body is ignored; without one, the body's first closing reference names the source
// issue. The repository is lower-cased here, the form a saved association takes.
function resolveSourceIssue(
  body: string | null | undefined,
  repository: string | undefined,
) {
  if (!repository) return undefined;
  const issue = firstClosingReference(body ?? "", repository);
  return issue === undefined
    ? undefined
    : { repo: repository.toLowerCase(), issue };
}

// Reads the source issue. A closing reference that names a missing issue or a pull request is `unusable` with its reason,
// not an error: it is the pull request author's text, and a typo must not fail the review. A saved association that
// cannot be read still fails it, as does an untrusted author.
async function readSourceIssue(
  fetchIssue: FetchIssue,
  { repo, issue }: { repo: string; issue: number },
  fromBody: boolean,
  inputsDirectory: string,
): Promise<
  | { source: { title: string; body?: string | null; images?: IssueImages } }
  | { unusable: string }
> {
  let record: unknown;
  try {
    record = await fetchIssue(repo, issue, { inputsDirectory });
  } catch (error) {
    // The source issue's title and body reach the model: one written by an untrusted author refuses the review.
    if (error instanceof UntrustedAuthorError)
      throw new ReviewRefusal("untrusted-author", error.message);
    if (fromBody && isMissingIssue(error))
      return { unusable: "it was not found" };
    throw error;
  }
  if (fromBody && isPullRequestRecord(record))
    return { unusable: "it is a pull request, not an issue" };
  return {
    source: record as {
      title: string;
      body?: string | null;
      images?: IssueImages;
    },
  };
}

// A read that found no such issue: GitHub's 404 (or 410), however the session reports it.
const isMissingIssue = (error: unknown) =>
  [404, 410].includes((error as { status?: number } | undefined)?.status ?? 0);

// The issues API returns pull requests too, marking them with `pull_request`.
const isPullRequestRecord = (record: unknown) =>
  typeof record === "object" &&
  record !== null &&
  ("pull_request" in record ||
    /\/pull\/\d+$/u.test((record as { url?: string }).url ?? ""));

function repositorySlugOrUndefined(repositoryPath: string) {
  try {
    return repositorySlug(repositoryPath);
  } catch {
    return undefined;
  }
}

export async function writeReviewRefusalSummary(refusal: { code: string }) {
  if (
    process.env.FACTORY_ACTIONS_SUMMARY !== "1" ||
    process.env.GITHUB_ACTIONS !== "true" ||
    !process.env.GITHUB_STEP_SUMMARY
  )
    return;
  await appendFile(
    process.env.GITHUB_STEP_SUMMARY,
    `## Review request\n\nRefusal: \`${refusal.code}\`\nNext action: inspect the pull request eligibility and reapply agent:review if appropriate.\n`,
  ).catch(() => console.error("Could not write the Review request summary"));
}

// The writers of a run: a review's prebuilt ones, new ones for an implementation or PR-head run, none otherwise.
export async function createRunWriters({
  options,
  request,
  task,
  stateDirectory,
  createWriters,
}: {
  options: RunOptions;
  request?: { writers?: Writers };
  task: RunTask;
  stateDirectory: string;
  createWriters: CreateWriters;
}) {
  // Writers: explicit FACTORY_WRITER_TOKEN when set, otherwise the operator's current gh identity (recorded in the run).
  // A PR-head run reports to the pull request itself.
  const reportIssue = options.reviewPullRequest ?? options.issue;
  const writers = request
    ? request.writers
    : (options.implementFromMain || options.reviewPullRequest !== undefined) &&
        !options.noWriters
      ? await createWriters({
          repositoryPath: resolve(options.repositoryPath),
          issue: reportIssue,
          diagnosticsDirectory: resolve(stateDirectory, "diagnostics", task.id),
          // Only an implementation run's source issue is closed on merge; a PR-head run reports to the PR itself.
          closesIssue: options.implementFromMain ? options.issue : undefined,
        })
      : undefined;
  return writers;
}

// A PR-head review starts at the pull request's current head: returns the task at that head, the commands from the
// target branch's tip, and the pull request with its comparison. Anything else returns its inputs unchanged.
// `writers!` below: a review run without a prebuilt request always has writers (`validateRunOptions` refuses
// `--review-pr` with `--no-writers`, pinned by the `--review-pr requires a repo and a report target or --no-writers`
// test in `pr-review-resolution.test.ts`, and `createRunWriters` makes them); a runtime guard would be new behaviour.
export async function resolveReviewPullRequest({
  options,
  request,
  task,
  commands,
  writers,
  stateDirectory,
  hostAccess,
}: {
  options: RunOptions;
  request?: { provenance?: Provenance };
  task: RunTask;
  commands: Commands;
  writers?: Writers;
  stateDirectory: string;
  hostAccess?: HostAccess;
}) {
  let reviewPullRequest;
  if (options.reviewPullRequest !== undefined) {
    // The run starts from the pull request's current head, whatever it is now.
    const provenance =
      request?.provenance ??
      (await prepareReviewRequest({
        tracker: reviewTracker(writers!),
        pullRequest: options.reviewPullRequest,
        taskId: task.id,
        repository: repositorySlugOrUndefined(resolve(options.repositoryPath)),
        stateDirectory,
        trust: trustPolicyOf(writers!.identity),
      }));
    // A replay's head is the one it was asked for, else the pull request's head as GitHub reports it (a merged pull
    // request's at merge).
    reviewPullRequest = {
      ...provenance.pullRequest,
      ...(options.replayHead ? { head: options.replayHead } : {}),
    };
    reviewPullRequest.factoryOwned = provenance.factoryOwned;
    ensureCommitAvailable(
      resolve(options.repositoryPath),
      reviewPullRequest.head,
      "Pull request head",
      hostAccess,
      // GitHub keeps a pull request's head here after its branch is deleted, a merge included.
      options.replay
        ? `refs/pull/${options.reviewPullRequest}/head`
        : undefined,
    );
    task = { ...task, input: { ...task.input, head: reviewPullRequest.head } };
    // The target branch is fetched once: its tip supplies the commands (never the PR head; the checks still
    // run on the head) and its merge-base with the head is what the reviewer compares against.
    const comparison = resolveReviewComparison({
      repositoryPath: resolve(options.repositoryPath),
      head: reviewPullRequest.head,
      baseBranch: reviewPullRequest.baseBranch,
      access: hostAccess,
    });
    reviewPullRequest = { ...reviewPullRequest, comparison };
    commands = await loadConfig(options.repositoryPath, comparison.targetTip);
  }
  return { task, commands, reviewPullRequest };
}
