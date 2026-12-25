// The Source association and Activity label request for the engine: which source issue a run is tied to, and when and how its labels are applied.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defaultStateDirectory } from "./engine.ts";
import { repositorySlug } from "./host-git.ts";
import {
  describeSourceIssue,
  normalizeSourceIssue,
  parseSourceIssueFlag,
  sameSourceIssue,
  taskSourceIssue,
  publishedPullRequestNumber,
  pullRequestTarget,
  type ActivityTarget,
  type PublishedState,
} from "./activity.ts";
import type { CliOptions } from "./cli-options.ts";
import type { Writers } from "./execution-inputs.ts";

interface SourceIssue {
  repo: string;
  issue: number;
}

export function resolveSourceIssue({
  options,
  task,
  resolvedRepository,
}: {
  options: CliOptions;
  task: unknown;
  resolvedRepository: string | undefined;
}) {
  if (options.issue !== undefined)
    return normalizeSourceIssue({
      repo: resolvedRepository,
      issue: options.issue,
    });
  const fromTask = taskSourceIssue(
    task as Parameters<typeof taskSourceIssue>[0],
  );
  if (options.sourceIssue === undefined) return fromTask;
  const fromFlag = parseSourceIssueFlag(options.sourceIssue, () =>
    options.repositoryPath
      ? repositorySlug(resolve(options.repositoryPath))
      : undefined,
  );
  if (fromTask && !sameSourceIssue(fromTask, fromFlag))
    throw new Error(
      `--source-issue ${describeSourceIssue(fromFlag)} differs from the task file's input.sourceIssue ${describeSourceIssue(fromTask)}`,
    );
  return fromFlag;
}

// The activity request for the engine. An issue run labels its source issue; a Review labels its pull request. Labels
// are enabled only for a run with such an activity target, writers (or a transport built for the target's repository)
// and a real runner; every other run saves and prints a visible skip. The tracker is built lazily, so a skipped run
// never looks up a credential for it.
export function issueActivity({
  options,
  writers,
  sourceIssue: source,
  createActivityTracker,
}: {
  options: CliOptions;
  writers: Pick<Writers, "tracker" | "activityTracker"> | undefined;
  sourceIssue: SourceIssue | undefined;
  createActivityTracker: (request: { target: ActivityTarget }) => unknown;
}) {
  // A Review labels the pull request it reviews (a hand-opened one included); every other run labels its source issue.
  const review = options.reviewPullRequest !== undefined;
  const reviewed = review
    ? reviewTarget(options.repositoryPath, options.reviewPullRequest!)
    : undefined;
  const skipReason = options.replay
    ? "replay"
    : options.noWriters
      ? "no-writers"
      : options.runner === "fixture"
        ? "fixture"
        : undefined;
  let built: Promise<unknown> | undefined;
  return {
    ...(source ? { source } : {}),
    ...(review ? { review } : {}),
    ...(reviewed ? { target: reviewed } : {}),
    ...(options.issue !== undefined || reviewed
      ? { clearAttention: true }
      : {}),
    ...(skipReason ? { skipReason } : {}),
    ...(options.automaticReviewLedger && options.issue !== undefined && source
      ? {
          reviewFollows: automaticReviewFollows(
            options.automaticReviewLedger,
            source.repo,
          ),
        }
      : {}),
    // One transport serves the add and the removal; a failed construction is never cached.
    // The engine passes the target it resolved (a saved one included).
    createTracker: async (request: { target: ActivityTarget }) => {
      built ??= Promise.resolve(buildTracker(request.target)).catch((error) => {
        built = undefined;
        throw error;
      });
      return built;
    },
    canonicalDirectory: defaultStateDirectory(),
    warn: (message: string) => console.error(message),
  };
  function buildTracker(target: ActivityTarget) {
    // The writers' tracker is bound to the checkout's repository; any other source repository needs its own.
    if (writers?.tracker && options.repositoryPath) {
      let checkout;
      try {
        checkout = repositorySlug(resolve(options.repositoryPath));
      } catch {
        checkout = undefined;
      }
      if (checkout?.toLowerCase() === target.repo)
        return writers.activityTracker
          ? writers.activityTracker(target)
          : writers.tracker;
    }
    return createActivityTracker({ target });
  }
}

// The reviewed pull request is in the checkout's repository (only same-repository pull requests are reviewed).
function reviewTarget(repositoryPath: string | undefined, number: number) {
  if (!repositoryPath) return undefined;
  try {
    const repo = repositorySlug(resolve(repositoryPath));
    return repo ? pullRequestTarget(repo, number) : undefined;
  } catch {
    return undefined;
  }
}

// The pull request an Implement run published, which the receiver's automatic review takes unless its ledger already
// lists it (`plan` in scripts/auto-review.ts, which coordinator/ cannot import). A ledger that cannot be read says the
// review will not follow, so the label never outlives a review nothing will start.
//
// The ledger is JSON lines that `start` and `finish` in scripts/auto-review.ts write (as of commit 5c7670d): each row
// has `repo` (owner/repo) and `pr` (the number) beside `event` and the times, and a torn line is skipped. This is a
// second implementation of the check in `plan`; the test "the coordinator's reader of the ledger agrees with plan on
// the rows the writers wrote" in scripts/auto-review.test.ts runs both over rows the writers produced.
function automaticReviewFollows(ledger: string, repo: string) {
  return (state: PublishedState) => {
    const number = publishedPullRequestNumber(state);
    if (number === undefined) return false;
    try {
      return !readFileSync(ledger, "utf8")
        .split("\n")
        .some((line) => {
          try {
            const row = JSON.parse(line) as { repo?: unknown; pr?: unknown };
            return (
              typeof row.repo === "string" &&
              row.repo.toLowerCase() === repo.toLowerCase() &&
              row.pr === number
            );
          } catch {
            return false;
          }
        });
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  };
}
