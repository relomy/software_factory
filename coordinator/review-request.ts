import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeSourceIssue } from "./activity.ts";
import { TASK_ID } from "./execution-run.ts";
import { UntrustedAuthorError, type TrustPolicy } from "./trusted-text.ts";
import { publicationBranch, resolveFactoryPullRequest } from "./publication.ts";
import { errorMessageText } from "./error-output.ts";
import { isMissing } from "./missing-file.ts";

export const REVIEW_USAGE =
  "Usage: node coordinator/cli.ts review --pr <number> --repo <checkout> [--provider codex|claude --model <model>] [--codex-home <auth directory>] [--claude-token-file <private file>] [--runner sandcastle] [--state-dir <path>] [--deadline-minutes <n>] [--replay [--head <sha>]]";

// The options a review request takes: the same repository, runner, provider, model, auth and state options as `run`.
// Anything that would supply identity or change the review path (a task file, a source issue, a branch, writer or
// resume options) is not accepted: the saved run record supplies identity and the review path stays unchanged.
const VALUE_OPTIONS = new Set([
  "--repo",
  "--state-dir",
  "--runner",
  "--model",
  "--provider",
  "--codex-home",
  "--claude-token-file",
  "--deadline-minutes",
  "--actions-run-id",
  "--actions-run-attempt",
]);

function positiveSafeInteger(value: string): number | undefined {
  const number = Number(value);
  return /^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(number)
    ? number
    : undefined;
}

/**
 * Splits `review` arguments into the requested pull request number and the remaining `run` options.
 *   -> { pullRequest, runArguments }
 */
export function parseReviewArguments(args: string[]) {
  let pullRequest: number | undefined;
  let replay = false;
  let head: string | undefined;
  let actionsRunId: number | undefined;
  let actionsRunAttempt: number | undefined;
  const runArguments: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]!;
    if (option === "--replay") {
      replay = true;
      continue;
    }
    if (
      option !== "--pr" &&
      option !== "--head" &&
      !VALUE_OPTIONS.has(option)
    ) {
      throw new Error(
        option.startsWith("--")
          ? `${option} is not accepted by review; the saved run record supplies identity and the review path is otherwise unchanged. ${REVIEW_USAGE}`
          : `Unexpected argument: ${option}. ${REVIEW_USAGE}`,
      );
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--"))
      throw new Error(
        option === "--pr"
          ? "--pr requires a pull request number"
          : `${option} requires a value`,
      );
    index += 1;
    if (option === "--pr") {
      if (!/^[1-9][0-9]{0,8}$/u.test(value))
        throw new Error("--pr requires a pull request number");
      pullRequest = Number(value);
    } else if (option === "--head") {
      if (!/^[0-9a-f]{40}$/iu.test(value))
        throw new Error("--head requires a full commit sha (40 hex digits)");
      head = value.toLowerCase();
    } else if (option === "--actions-run-id") {
      actionsRunId = positiveSafeInteger(value);
    } else if (option === "--actions-run-attempt") {
      actionsRunAttempt = positiveSafeInteger(value);
    } else runArguments.push(option, value);
  }
  if (pullRequest === undefined)
    throw new Error(`--pr is required. ${REVIEW_USAGE}`);
  if (head !== undefined && !replay)
    throw new Error(`--head requires --replay. ${REVIEW_USAGE}`);
  return {
    pullRequest,
    runArguments,
    replay,
    head,
    ...(actionsRunId !== undefined && actionsRunAttempt !== undefined
      ? { actionsRun: { id: actionsRunId, attempt: actionsRunAttempt } }
      : {}),
  };
}

const RUN_MARKER = /<!--[ \t]*software-factory-run:([^\s>]*)[ \t]*-->/giu;
const SAVED_PULL_REQUEST_URL =
  /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)\/?$/u;

// What a review request reads of a saved run record. The file is untrusted JSON: every field is checked before use,
// so a missing `publication.pullRequest` is refused there, not here.
interface SavedRecord {
  taskId?: string;
  sourceAssociation?: unknown;
  publication?: {
    branch?: string;
    pullRequest: { number?: number; url?: string };
  };
}

// A saved-record read failure; `cause` is the file system or parse error when there is one.
interface SavedRecordError extends Error {
  cause?: Error & { code?: string };
}

/**
 * Validates a review request against the saved run record and returns what the review path needs. Reads only; every
 * refusal throws before any lease-protected work. Identity comes from the saved record and its saved publication
 * facts, never from pull request text: the pull request supplies only the task id marker that locates the record,
 * which the record's own facts must then confirm.
 *   tracker.getPullRequest({ number }) -> { number, state, branch, head, crossRepository, body, ... }
 *   -> { source, branch, factoryOwned, pullRequest }
 * `source` is the saved association; `branch` belongs to the caller's review `taskId`; `pullRequest` is the open pull
 * request; `factoryOwned` is true only when a saved record confirmed it, and the caller copies it onto the pull request.
 */
export async function prepareReviewRequest({
  pullRequest: number,
  taskId,
  tracker,
  repository,
  stateDirectory,
  trust,
  replay = false,
}: {
  pullRequest: number;
  taskId: string;
  /** A replay reviews a closed or merged pull request too, and one whose saved run record is missing. */
  replay?: boolean;
  /** Who is trusted besides owners and collaborators: the run's own App identity. */
  trust: TrustPolicy;
  tracker: Parameters<typeof resolveFactoryPullRequest>[0]["tracker"];
  repository: string | undefined;
  stateDirectory: string;
}): Promise<{
  source: ReturnType<typeof normalizeSourceIssue> | undefined;
  branch: string;
  factoryOwned: boolean;
  pullRequest: Awaited<ReturnType<typeof resolveFactoryPullRequest>> & {
    factoryOwned?: boolean;
  };
}> {
  let pr;
  try {
    pr = await resolveFactoryPullRequest({
      tracker,
      number,
      trust,
      allowClosed: replay,
    });
  } catch (error) {
    if (error instanceof UntrustedAuthorError)
      throw new ReviewRefusal("untrusted-author", error.message);
    if (
      /only an open pull request can be reviewed/u.test(
        (error as Error).message,
      )
    )
      throw new ReviewRefusal("not-open", (error as Error).message);
    if (
      /only same-repository pull requests can be reviewed/u.test(
        (error as Error).message,
      )
    )
      throw new ReviewRefusal("cross-repository", (error as Error).message);
    throw error;
  }
  const savedTaskId = markedTaskId(pr.body, number);
  if (!savedTaskId)
    return {
      source: undefined,
      branch: publicationBranch(taskId),
      factoryOwned: false,
      pullRequest: pr,
    };
  let saved: SavedRecord;
  try {
    saved = await readSavedRecord(stateDirectory, savedTaskId);
  } catch (error) {
    const cause = (error as SavedRecordError).cause;
    const absent = isMissing(cause) || cause instanceof SyntaxError;
    // A replay has no saved run to confirm the marker: it reviews the pull request as an unmarked one. A record that
    // exists is not an absence: one that names another task contradicts the pull request, and one that cannot be
    // parsed is unverifiable, so both refuse.
    if (replay && isMissing(cause))
      return {
        source: undefined,
        branch: publicationBranch(taskId),
        factoryOwned: false,
        pullRequest: pr,
      };
    if (!cause || absent)
      throw new ReviewRefusal(
        "unverified-marker",
        (error as SavedRecordError).message,
      );
    throw error;
  }
  const prefix = `Saved run ${savedTaskId}`;

  let source: ReturnType<typeof normalizeSourceIssue> | undefined;
  try {
    if (saved.sourceAssociation !== undefined)
      source = normalizeSourceIssue(
        saved.sourceAssociation,
        "saved source issue",
      );
  } catch {
    throw new ReviewRefusal(
      "unverified-marker",
      `${prefix} has an invalid saved source association`,
    );
  }
  const publication = saved.publication;
  if (!publication || typeof publication !== "object")
    throw new ReviewRefusal(
      "unverified-marker",
      `${prefix} has no saved publication`,
    );
  const savedPullRequest = publication.pullRequest;
  if (!Number.isSafeInteger(savedPullRequest?.number))
    throw new ReviewRefusal(
      "unverified-marker",
      `${prefix} has no saved publication.pullRequest.number`,
    );
  if (typeof savedPullRequest.url !== "string" || !savedPullRequest.url)
    throw new ReviewRefusal(
      "unverified-marker",
      `${prefix} has no saved publication.pullRequest.url`,
    );
  if (typeof publication.branch !== "string" || !publication.branch)
    throw new ReviewRefusal(
      "unverified-marker",
      `${prefix} has no saved publication.branch`,
    );

  if (savedPullRequest.number !== number)
    throw new ReviewRefusal(
      "unverified-marker",
      `${prefix}: publication.pullRequest.number is ${savedPullRequest.number}, not #${number}`,
    );
  const url = SAVED_PULL_REQUEST_URL.exec(savedPullRequest.url);
  if (!url)
    throw new ReviewRefusal(
      "unverified-marker",
      `${prefix}: publication.pullRequest.url ${savedPullRequest.url} is not a GitHub pull request URL`,
    );
  if (Number(url[2]) !== savedPullRequest.number)
    throw new ReviewRefusal(
      "unverified-marker",
      `${prefix}: publication.pullRequest.url names pull request #${url[2]} but publication.pullRequest.number is ${savedPullRequest.number}`,
    );
  if (!repository || url[1]!.toLowerCase() !== repository.toLowerCase())
    throw new ReviewRefusal(
      "unverified-marker",
      `${prefix}: publication.pullRequest.url names repository ${url[1]}, not ${repository} (the --repo origin)`,
    );
  if (publication.branch !== publicationBranch(savedTaskId))
    throw new ReviewRefusal(
      "unverified-marker",
      `${prefix}: publication.branch ${publication.branch} is not ${publicationBranch(savedTaskId)}`,
    );
  if (pr.branch !== publication.branch)
    throw new ReviewRefusal(
      "unverified-marker",
      `Pull request #${number} head branch ${pr.branch} is not the saved branch ${publication.branch}`,
    );

  return {
    source,
    branch: publicationBranch(taskId),
    factoryOwned: true,
    pullRequest: pr,
  };
}

/** Every code a refused Review request carries; each is a row `refused/<code>` of docs/coordinator/run-ends.md. */
export const REVIEW_REFUSAL_CODES = [
  "untrusted-author",
  "not-open",
  "cross-repository",
  "unverified-marker",
] as const;

export type ReviewRefusalCode = (typeof REVIEW_REFUSAL_CODES)[number];

/** The CLI exit code of a refused Review request, before any run starts. */
export const REVIEW_REFUSAL_EXIT_CODE = 4;

export class ReviewRefusal extends Error {
  declare code: ReviewRefusalCode;
  readonly stopCode = "refusal";

  constructor(code: ReviewRefusalCode, message: string) {
    super(message);
    this.name = "ReviewRefusal";
    this.code = code;
  }
}

// A fresh review task id. The caller mints it before reading anything, so writers can be given the task's own diagnostics
// directory.
export function newReviewTaskId(pullRequest: number) {
  return `review-${pullRequest}-${randomBytes(4).toString("hex")}`;
}

// The factory run marker names the saved run. Several different markers are ambiguous; a marker that is not a valid
// task id never reaches a path.
function markedTaskId(body: string | null | undefined, number: number) {
  const markers = [...(body ?? "").matchAll(RUN_MARKER)];
  const candidates = [
    ...(body ?? "").matchAll(/<!--[ \t]*software-factory-run:/giu),
  ];
  if (candidates.length !== markers.length)
    throw new ReviewRefusal(
      "unverified-marker",
      `Pull request #${number} carries a malformed factory run marker`,
    );
  const ids = [...new Set(markers.map((match) => match[1]))];
  if (ids.length > 1)
    throw new ReviewRefusal(
      "unverified-marker",
      `Pull request #${number} carries more than one factory run marker; refusing to guess which run it belongs to`,
    );
  if (!ids.length) return undefined;
  if (!ids[0] || !TASK_ID.test(ids[0]))
    throw new ReviewRefusal(
      "unverified-marker",
      `Pull request #${number} carries an invalid task id in its factory run marker`,
    );
  return ids[0];
}

async function readSavedRecord(
  stateDirectory: string,
  taskId: string,
): Promise<SavedRecord> {
  let saved: SavedRecord | undefined;
  try {
    saved = JSON.parse(
      await readFile(join(stateDirectory, `${taskId}.json`), "utf8"),
    ) as SavedRecord | undefined;
  } catch (error) {
    if (isMissing(error))
      throw new Error(
        `There is no saved run record for task ${taskId} in ${stateDirectory}; only a run the factory published can be reviewed`,
        { cause: error },
      );
    throw new Error(
      `The saved run record for task ${taskId} cannot be read: ${errorMessageText(error)}`,
      { cause: error },
    );
  }
  if (saved?.taskId !== taskId)
    throw new Error(
      `The saved run record file for task ${taskId} names task ${saved?.taskId ?? "none"}`,
    );
  return saved;
}

/** The task the existing review path runs: a fresh review task, never the saved run's. */
export function reviewTask({
  taskId,
  pullRequest,
}: {
  taskId: string;
  pullRequest: number;
}) {
  return {
    id: taskId,
    title: `Review pull request #${pullRequest}`,
    request: `Review factory pull request #${pullRequest}.`,
    input: {},
  };
}
