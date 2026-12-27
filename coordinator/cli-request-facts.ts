// What the CLI's own parsers say of a request line, for the run record of a run that ended before the engine saved one.
// A field the line does not say, or a line a parser refuses, is null. Used by `coordinator/cli.ts`.
import { resolve } from "node:path";
import { parseOptions } from "./cli-options.ts";
import { parseExploreOptions } from "./explore.ts";
import { repositorySlug } from "./host-git.ts";
import { issueTaskId } from "./issue-task.ts";
import { parseReviewArguments } from "./review-request.ts";
import { parseUpdateBranchArguments } from "./update-branch.ts";
import { withoutWriterFlags } from "./writer-session.ts";
import type { RunRequest } from "./run-record.ts";

const OPERATIONS = {
  run: "implement",
  review: "review",
  explore: "explore",
  "update-branch": "update-branch",
} as const;

const NONE: Omit<RunRequest, "operation"> = {
  repository: null,
  number: null,
  taskId: null,
};

const positive = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : null;

// The GitHub repository a checkout's origin names, or null where it cannot be read.
function repositoryOf(checkout: string | undefined) {
  if (!checkout) return null;
  try {
    return repositorySlug(resolve(checkout)) ?? null;
  } catch {
    return null;
  }
}

function runFacts(args: string[]): Omit<RunRequest, "operation"> {
  const options = parseOptions(args);
  const repository = repositoryOf(options.repositoryPath);
  const issue = positive(options.issue);
  const review = positive(options.reviewPullRequest);
  return {
    repository,
    number: review ?? issue,
    taskId:
      repository && issue && review === null
        ? issueTaskId(repository, issue, { noWriters: options.noWriters })
        : null,
  };
}

function reviewFacts(args: string[]): Omit<RunRequest, "operation"> {
  const { pullRequest, runArguments } = parseReviewArguments(args);
  return {
    ...NONE,
    repository: repositoryOf(parseOptions(runArguments).repositoryPath),
    number: pullRequest,
  };
}

function updateBranchFacts(args: string[]): Omit<RunRequest, "operation"> {
  const { pullRequest, runArguments } = parseUpdateBranchArguments(args);
  return {
    ...NONE,
    repository: repositoryOf(parseOptions(runArguments).repositoryPath),
    number: pullRequest,
  };
}

function exploreFacts(args: string[]): Omit<RunRequest, "operation"> {
  const { options, repo } = parseExploreOptions(args);
  return { ...NONE, repository: repo, number: positive(options.issue) };
}

/** The facts of a request line: its operation, the repository its checkout names, the issue or pull request it targets
 * and, for an implementation of an issue, the task it runs as. */
const FACTS: Partial<
  Record<
    NonNullable<RunRequest["operation"]>,
    (args: string[]) => Omit<RunRequest, "operation">
  >
> = {
  review: reviewFacts,
  "update-branch": updateBranchFacts,
  explore: exploreFacts,
};

export function requestFactsOf(line: readonly string[]): RunRequest {
  const args = withoutWriterFlags(line);
  const command = args[0];
  const operation =
    command !== undefined && Object.hasOwn(OPERATIONS, command)
      ? OPERATIONS[command as keyof typeof OPERATIONS]
      : null;
  if (!operation) return { operation, ...NONE };
  const rest = args.slice(1);
  try {
    const facts = (FACTS[operation] ?? runFacts)(rest);
    return { operation, ...facts };
  } catch {
    return { operation, ...NONE };
  }
}
