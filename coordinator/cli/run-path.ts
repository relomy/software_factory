// The run path shared by `run` and `review`: admission, execution inputs, writers, the review pull request and
// the admitted run, with the Actions request summary around it. Private to `coordinator/cli.ts`.
import { resolve } from "node:path";
import { repositorySlug } from "../host-git.ts";
import { writeRequestSummary } from "../actions-summary.ts";
import { ReviewRefusal } from "../review-request.ts";
import { validateRunOptions, type CliOptions } from "../cli-options.ts";
import type {
  MainRunDependencies,
  RunDependencies,
} from "../cli-dependencies.ts";
import { diffBaseOfSavedRun } from "../diff-base.ts";
import { readSavedState, resolveExecutionInputs } from "../execution-inputs.ts";
import { executionRun } from "../execution-run.ts";
import {
  createRunWriters,
  prepareReview,
  resolveReviewPullRequest,
  writeReviewRefusalSummary,
} from "../review-admission.ts";
import {
  reportRequestRefusal,
  reportUnstartedRun,
  type RequestRefusalFacts,
} from "../request-refusal.ts";
import { defaultStateDirectory } from "../engine.ts";
import { issueTaskId } from "../issue-task.ts";
import { lockRequestConversation } from "../request-lock.ts";
import { ModelRefusal } from "../request-model.ts";
import { admitRun } from "../run-admission.ts";
import { executeAdmittedRun } from "../run-execution.ts";

type Prepared = Awaited<ReturnType<typeof prepareReview>>;

export async function runWithOptions(
  options: CliOptions,
  request: Prepared["request"] | undefined,
  dependencies: MainRunDependencies,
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
  {
    createWriters,
    fetchIssue,
    fetchOpenBlockers,
    ...dependencies
  }: RunDependencies,
) {
  validateRunOptions(options, { hasRequest: Boolean(request) });
  // A refusal chooses its own label (or none), so a refused request gets no second write.
  let refusalReported = false;
  // A requested Implement run that fails before the engine starts it: its request is consumed and nothing retries it,
  // so it leaves `agent:needs-attention`. From the engine on, the run's own lifecycle labels.
  const attendFailure = async () => {
    if (
      refusalReported ||
      options.noWriters ||
      request ||
      options.issue === undefined ||
      options.reviewPullRequest !== undefined
    )
      return;
    try {
      const repo = repositorySlug(resolve(options.repositoryPath)) as string;
      const stateDirectory = options.stateDir
        ? resolve(options.stateDir)
        : defaultStateDirectory();
      const taskId = issueTaskId(repo.replaceAll("/", "-"), options.issue);
      await reportUnstartedRun(
        { repo, issue: options.issue },
        async () =>
          (
            await createRunWriters({
              options,
              request,
              task: { id: taskId, input: {} },
              stateDirectory,
              createWriters,
            })
          )?.tracker,
      );
    } catch {
      // The failure being reported stays the run's error.
    }
  };
  const execution = {
    ...dependencies,
    createPhaseRunner: (async (
      ...runner: Parameters<typeof dependencies.createPhaseRunner>
    ) => {
      try {
        return await dependencies.createPhaseRunner(...runner);
      } catch (error) {
        await attendFailure();
        throw error;
      }
    }) as typeof dependencies.createPhaseRunner,
  };
  const { hostAccess } = execution;
  const beforeEngine = async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      return await step();
    } catch (error) {
      await attendFailure();
      throw error;
    }
  };
  // The writer session is opened in `main` before admission; a refusal builds the run's writers from it on demand, so
  // its comment goes through the same session and no other.
  const reportRefusal = ({
    stateDirectory,
    ...refusal
  }: Omit<RequestRefusalFacts, "repo"> & { stateDirectory: string }) => {
    refusalReported = true;
    return reportRequestRefusal(
      // Admission has resolved this checkout's repository, so the issue's repository is known.
      {
        ...refusal,
        repo: repositorySlug(resolve(options.repositoryPath!)) as string,
      },
      async () =>
        (
          await createRunWriters({
            options,
            request,
            task: { id: refusal.taskId, input: {} },
            stateDirectory,
            createWriters,
          })
        )?.tracker,
    );
  };
  const admitted = await beforeEngine(() =>
    admitRun(options, request, {
      fetchIssue,
      fetchOpenBlockers,
      ...execution,
      reportRefusal,
    }),
  );
  const { stateDirectory } = admitted;

  const { commands, savedExecution, savedState } = await beforeEngine(() =>
    resolveExecutionInputs({
      ...admitted,
      options,
      hostAccess,
    }).catch(async (error: unknown) => {
      // Only an implementation request reads a footer, so a model refusal always has an issue.
      if (!(error instanceof ModelRefusal) || options.issue === undefined)
        throw error;
      execution.setRequestSummary({ route: "refuse", code: error.code });
      if (!options.noWriters) {
        const taskId = admitted.task.id;
        await reportRefusal({
          code: error.code,
          message: error.message,
          taskId,
          // A retry is refused against the saved run it would have replaced.
          runId: await readSavedState(stateDirectory, taskId)
            .then(
              (record: Parameters<typeof executionRun>[0] | undefined) =>
                executionRun(record ?? {}, taskId).runId,
            )
            .catch(() => null),
          issue: options.issue,
          stateDirectory,
        });
      }
      throw error;
    }),
  );

  const { runWriters: writers, resolvedRun: resolved } = await beforeEngine(
    async () => {
      const runWriters = await createRunWriters({
        options,
        request,
        task: admitted.task,
        stateDirectory,
        createWriters,
      });
      const resolvedRun = await resolveReviewPullRequest({
        options,
        request,
        task: admitted.task,
        commands,
        writers: runWriters,
        stateDirectory,
        hostAccess,
      });
      return { runWriters, resolvedRun };
    },
  );
  // The author checks have passed (the issue's author at admission), so lock the issue's conversation. Managed
  // admission (`assertCanonicalAdmission`) runs later and may still refuse the owner's request. A review does not lock
  // its pull request: GitHub refuses the App's own review comment on a locked pull request (HTTP 403).
  if (writers && !request && options.issue !== undefined)
    await beforeEngine(() =>
      lockRequestConversation(writers.tracker, { number: options.issue }),
    );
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
    execution,
  );
}
