// The Source association and Activity label request for the engine: which source issue a run is tied to, and when and how its labels are applied.
import { resolve } from "node:path";
import { defaultStateDirectory } from "./engine.ts";
import { repositorySlug } from "./host-git.ts";
import {
  describeSourceIssue,
  normalizeSourceIssue,
  parseSourceIssueFlag,
  sameSourceIssue,
  taskSourceIssue,
  pullRequestTarget,
  type ActivityTarget,
} from "./activity.ts";
import type { CliOptions } from "./cli-options.ts";

interface SourceIssue {
  repo: string;
  issue: number;
}

interface ActivityTrackerRequest {
  source?: SourceIssue;
  target?: ActivityTarget;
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
    task as Parameters<typeof taskSourceIssue>[0]
  );
  if (options.sourceIssue === undefined) return fromTask;
  const fromFlag = parseSourceIssueFlag(options.sourceIssue, () =>
    options.repositoryPath
      ? repositorySlug(resolve(options.repositoryPath))
      : undefined
  );
  if (fromTask && !sameSourceIssue(fromTask, fromFlag))
    throw new Error(
      `--source-issue ${describeSourceIssue(fromFlag)} differs from the task file's input.sourceIssue ${describeSourceIssue(fromTask)}`
    );
  return fromFlag;
}

// The issue-activity request for the engine. Labels are enabled only for a run with an explicit source issue, writers
// (or a transport built for the source repository) and a real runner; every other run saves and prints a visible
// skip. The tracker is built lazily, so a skipped run never looks up a credential for it.
export function issueActivity({
  options,
  writers,
  sourceIssue: source,
  createActivityTracker,
}: {
  options: CliOptions;
  writers: { tracker?: unknown } | undefined;
  sourceIssue: SourceIssue | undefined;
  createActivityTracker: (target: SourceIssue) => unknown;
}) {
  // A Review labels the pull request it reviews (a hand-opened one included); every other run labels its source issue.
  const reviewed =
    options.reviewPullRequest !== undefined
      ? reviewTarget(options.repositoryPath, options.reviewPullRequest)
      : undefined;
  const skipReason = options.noWriters
    ? "no-writers"
    : options.runner === "fixture"
      ? "fixture"
      : undefined;
  let built: Promise<unknown> | undefined;
  return {
    ...(source ? { source } : {}),
    ...(reviewed ? { target: reviewed } : {}),
    ...(options.issue !== undefined || reviewed
      ? { clearAttention: true }
      : {}),
    ...(skipReason ? { skipReason } : {}),
    // One transport serves the add and the removal; a failed construction is never cached.
    createTracker: async (effective?: ActivityTrackerRequest) => {
      built ??= Promise.resolve(
        buildTracker(
          effective?.target ??
            reviewed ??
            sourceTarget(effective?.source ?? source)
        )
      ).catch((error) => {
        built = undefined;
        throw error;
      });
      return built;
    },
    canonicalDirectory: defaultStateDirectory(),
    warn: (message: string) => console.error(message),
  };
  function buildTracker(target: { repo: string; number: number } | undefined) {
    // The writers' tracker is bound to the checkout's repository; any other source repository needs its own.
    if (writers?.tracker && target && options.repositoryPath) {
      let checkout;
      try {
        checkout = repositorySlug(resolve(options.repositoryPath));
      } catch {
        checkout = undefined;
      }
      if (checkout?.toLowerCase() === target.repo) return writers.tracker;
    }
    return createActivityTracker({
      repo: target!.repo,
      issue: target!.number,
    });
  }
}

const sourceTarget = (source: SourceIssue | undefined) =>
  source ? { repo: source.repo, number: source.issue } : undefined;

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
