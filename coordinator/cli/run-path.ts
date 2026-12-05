// The run path shared by `run` and `review`: admission, execution inputs, writers, the review pull request and
// the admitted run, with the Actions request summary around it. Private to `coordinator/cli.ts`.
import { writeRequestSummary } from "../actions-summary.mjs";
import { ReviewRefusal } from "../review-request.mjs";
import { validateRunOptions, type CliOptions } from "../cli-options.ts";
import type {
  MainRunDependencies,
  RunDependencies,
} from "../cli-dependencies.ts";
import { diffBase } from "../diff-base.ts";
import { resolveExecutionInputs } from "../execution-inputs.ts";
import {
  createRunWriters,
  prepareReview,
  resolveReviewPullRequest,
  writeReviewRefusalSummary,
} from "../review-admission.ts";
import { admitRun } from "../run-admission.ts";
import { executeAdmittedRun } from "../run-execution.ts";

type Prepared = Awaited<ReturnType<typeof prepareReview>>;

export async function runWithOptions(
  options: CliOptions,
  request: Prepared["request"] | undefined,
  dependencies: MainRunDependencies
) {
  const summarizeInActions =
    (options.issue !== undefined || options.reviewPullRequest !== undefined) &&
    process.env.FACTORY_ACTIONS_SUMMARY === "1" &&
    process.env.GITHUB_ACTIONS === "true" &&
    Boolean(process.env.GITHUB_STEP_SUMMARY);
  let requestSummary: unknown;
  try {
    return await executeRun(options, request, {
      ...dependencies,
      summarizeInActions,
      setRequestSummary: (facts: unknown) => {
        requestSummary = facts;
      },
    });
  } catch (error) {
    if (!(error instanceof ReviewRefusal)) throw error;
    console.error(error.message);
    if (summarizeInActions) await writeReviewRefusalSummary(error);
    return 4;
  } finally {
    if (summarizeInActions && requestSummary)
      await writeRequestSummary(requestSummary);
  }
}

// The run path shared by `run` and `review`. `request` supplies review's pre-built task and writers.
async function executeRun(
  options: CliOptions,
  request: Prepared["request"] | undefined,
  { createWriters, fetchIssue, ...execution }: RunDependencies
) {
  const { hostAccess } = execution;
  validateRunOptions(options, { hasRequest: Boolean(request) });
  const admitted = await admitRun(options, request, {
    fetchIssue,
    ...execution,
  });
  const { stateDirectory } = admitted;

  const { commands, savedExecution, savedState } = await resolveExecutionInputs(
    {
      ...admitted,
      options,
      hostAccess,
    }
  );

  const writers = await createRunWriters({
    options,
    request,
    task: admitted.task,
    stateDirectory,
    createWriters,
  });
  const resolved = await resolveReviewPullRequest({
    options,
    request,
    task: admitted.task,
    commands,
    writers,
    stateDirectory,
    hostAccess,
  });
  return executeAdmittedRun(
    {
      ...admitted,
      task: resolved.task,
      // A recovered run keeps the diff base its saved state implies; a new run takes its starting commit (the task
      // head) and, for a PR-head review, the comparison base just resolved.
      diffBase: diffBase({
        startingCommit: savedState?.startingCommit ?? resolved.task.input.head,
        reviewBase:
          resolved.reviewPullRequest?.comparison.mergeBase ??
          savedState?.pullRequestReview?.mergeBase,
      }),
    },
    {
      options,
      commands: resolved.commands,
      savedExecution,
      writers,
      reviewPullRequest: resolved.reviewPullRequest,
    },
    execution
  );
}
