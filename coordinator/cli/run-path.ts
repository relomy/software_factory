// The run path shared by `run` and `review`: admission, execution inputs, writers, the review pull request and
// the admitted run, with the Actions request summary around it. Private to `coordinator/cli.ts`.
import { writeRequestSummary } from "../actions-summary.ts";
import { ReviewRefusal } from "../review-request.ts";
import { validateRunOptions, type CliOptions } from "../cli-options.ts";
import type {
  MainRunDependencies,
  RunDependencies,
} from "../cli-dependencies.ts";
import { diffBaseOfSavedRun } from "../diff-base.ts";
import { resolveExecutionInputs } from "../execution-inputs.ts";
import {
  createRunWriters,
  prepareReview,
  resolveReviewPullRequest,
  writeReviewRefusalSummary,
} from "../review-admission.ts";
import { reportRequestRefusal } from "../request-refusal.ts";
import { lockRequestConversation } from "../request-lock.ts";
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
    // The writer session is opened in `main` before admission; a routing refusal builds the run's writers from it on
    // demand, so its comment goes through the same session and no other.
    reportRefusal: ({ stateDirectory, ...refusal }) =>
      reportRequestRefusal(
        refusal,
        async () =>
          (
            await createRunWriters({
              options,
              request,
              task: { id: refusal.taskId, input: {} },
              stateDirectory,
              createWriters,
            })
          )?.tracker
      ),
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
  // The author checks have passed (the issue's author at admission, a pull request's in `resolveReviewPullRequest`), so
  // lock the conversation the request was made on (a prepared review locked its pull request already). Managed
  // admission (`assertCanonicalAdmission`) runs later and may still refuse the owner's request.
  if (writers && !request) {
    const number = options.reviewPullRequest ?? options.issue;
    if (number !== undefined)
      await lockRequestConversation(writers.tracker, {
        kind:
          options.reviewPullRequest === undefined ? "issue" : "pull request",
        number,
      });
  }
  return executeAdmittedRun(
    { ...admitted, task: resolved.task },
    {
      options,
      commands: resolved.commands,
      savedExecution,
      writers,
      reviewPullRequest: resolved.reviewPullRequest,
      // A recovered run keeps the diff base its saved state implies; a new run passes what it will record: its
      // starting commit (the task head) and, for a PR-head review, the comparison just resolved as its review record.
      diffBase: diffBaseOfSavedRun({
        startingCommit: savedState?.startingCommit ?? resolved.task.input.head,
        pullRequestReview:
          resolved.reviewPullRequest?.comparison ??
          savedState?.pullRequestReview,
      }),
    },
    execution
  );
}
