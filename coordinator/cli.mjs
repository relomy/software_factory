#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writerAccess } from "./writer-access.mjs";
import { errorExcerpt, errorMessageText } from "./error-output.mjs";
import {
  writePublicationSummary,
  writeRequestSummary,
} from "./actions-summary.mjs";
import {
  createExploreGithub as productionExploreGithub,
  runExploreCommand,
} from "./explore.mjs";
import { gitChildEnv } from "./git-env.mjs";
import { createLangfuseObserver } from "./observation.mjs";
import { hostGit, repositorySlug } from "./host-git.mjs";
import { describeEndedRun, exitCodeForStatus } from "./cli-output.mjs";
import { FixturePhaseRunner } from "./fixture-runner.mjs";
import { gitFileReader, loadFactoryConfig } from "./factory-config.mjs";
import {
  defaultStateDirectory,
  loadTask,
  resolveMainTip,
  runTask,
} from "./engine.mjs";
import {
  publicationIntent,
  publicationNeedsOperator,
  publicationRecoveryProblem,
} from "./recovery-classification.mjs";
import { checkCommitHooks } from "./hook-gate.mjs";
import {
  initializeRunRepository,
  reconcileRunRepository,
  reopenRunRepository,
} from "./run-repository.mjs";

import { runStatusCommand } from "./status.mjs";
import { ABANDON_USAGE, runAbandonCommand } from "./abandon.mjs";
import { REPAIR_USAGE, runRepairActivityCommand } from "./activity-repair.mjs";
import {
  createActivityTracker as createProductionActivityTracker,
  createGhRunner,
  createImplementationWriters,
} from "./gh.mjs";
import {
  parseSourceIssueFlag,
  describeSourceIssue,
  issueNeedsAttention,
  normalizeSourceIssue,
  sameSourceIssue,
  taskSourceIssue,
} from "./activity.mjs";
import {
  resolveFactoryPullRequest,
  publicationBranch,
} from "./publication.mjs";
import { resolveReviewComparison } from "./review-comparison.mjs";
import {
  REVIEW_USAGE,
  parseReviewArguments,
  newReviewTaskId,
  prepareReviewRequest,
  reviewTask,
  ReviewRefusal,
} from "./review-request.mjs";
import { issueTaskId, taskFromIssue } from "./issue-task.mjs";
import {
  needsCurrentTask,
  routeImplementRequest,
} from "./implement-routing.mjs";
import { RetryRefusal } from "./retry.mjs";
import { runStorageDirectory } from "./run-storage-directory.mjs";
import { executionRun } from "./execution-run.mjs";
import { savedRetryFacts } from "./retry-text.mjs";

import {
  resolveModelSelection,
  assertModelSelection,
} from "./model-selection.mjs";
import {
  createProcessDiagnostics,
  installProcessReporters,
} from "./process-diagnostics.mjs";

// Resolves to the process exit code. `createWriters` and `createPhaseRunner` are the injectable seams
// (GitHub writers and the phase runner); the defaults are the production adapters.
// Workflow fixtures may pin `coordinatorIdentity`; omission retains the engine's real checkout capture.
export async function main(
  args,
  {
    createWriters = createImplementationWriters,
    createPhaseRunner = makePhaseRunner,
    createExploreGithub,
    createActivityTracker = createProductionActivityTracker,
    gh = createGhRunner(),
    fetchIssue = async (repo, issue) =>
      JSON.parse(
        await gh([
          "issue",
          "view",
          String(issue),
          "--repo",
          repo,
          "--json",
          "title,body,comments,url",
        ])
      ),
    reportProcessLifecycle = false,
    observeProcess = observeStatusProcess,
    coordinatorIdentity,
  } = {}
) {
  let routedOptions;
  const session = await writerAccess(args, {
    gh,
    stateDirectory: defaultStateDirectory(),
    preflight: ([command, ...commandArgs]) => {
      if (command !== "run" || !commandArgs.includes("--route-saved-state"))
        return;
      routedOptions = parseOptions(commandArgs);
      validateRouteFlagUsage(routedOptions);
    },
  });
  args = session.args;
  const hostAccess = session.access;
  if (session.gh) {
    const bind = (factory) => (options) =>
      factory({
        ...options,
        env: session.env,
        gh: session.gh,
        strictIdentity: session.strictIdentity,
        access: hostAccess,
      });
    createWriters = bind(createWriters);
    createActivityTracker = bind(createActivityTracker);
    createExploreGithub = bind(createExploreGithub ?? productionExploreGithub);
    fetchIssue = async (repo, issue) =>
      JSON.parse(
        await session.gh([
          "issue",
          "view",
          String(issue),
          "--repo",
          repo,
          "--json",
          "title,body,comments,url",
        ])
      );
  }
  if (args[0] === "status")
    return runStatusCommand(args.slice(1), { observeProcess });
  if (args[0] === "abandon") return runAbandonCommand(args.slice(1));
  if (args[0] === "repair-activity")
    return runRepairActivityCommand(args.slice(1), {
      createTracker: ({ source }) =>
        createActivityTracker({ repo: source.repo }),
    });
  if (args[0] === "explore")
    return runExploreCommand(args.slice(1), {
      createPhaseRunner,
      createExploreGithub,
      hostAccess,
    });
  if (args[0] === "review") {
    let prepared;
    try {
      prepared = await prepareReview(args.slice(1), { createWriters });
    } catch (error) {
      if (!(error instanceof ReviewRefusal)) throw error;
      console.error(error.message);
      await writeReviewRefusalSummary(error);
      return 4;
    }
    return runWithOptions(prepared.options, prepared.request, {
      createWriters,
      createPhaseRunner,
      createActivityTracker,
      coordinatorIdentity,
      fetchIssue,
      reportProcessLifecycle,
      hostAccess,
    });
  }
  if (args[0] !== "run") {
    throw new Error(
      `Usage: node coordinator/cli.mjs run --task <task.json> [options] | ${commandUsage(REVIEW_USAGE)} | explore --repo <checkout> --issue <number> --model <model> [--provider codex --codex-home <auth directory> | --provider claude --claude-token-file <private file>] [options] | ${commandUsage(REPAIR_USAGE)} | ${commandUsage(ABANDON_USAGE)} | explore publish --repo <checkout> --issue <number> --run-id <saved run> [--state-dir <path>]`
    );
  }
  return runWithOptions(
    routedOptions ?? parseOptions(args.slice(1)),
    undefined,
    {
      createWriters,
      createPhaseRunner,
      createActivityTracker,
      coordinatorIdentity,
      fetchIssue,
      reportProcessLifecycle,
      hostAccess,
    }
  );
}

function validateRouteFlagUsage(options) {
  if (
    options.routeSavedState &&
    (!options.repositoryPath ||
      !Number.isSafeInteger(options.issue) ||
      options.issue < 1 ||
      options.noWriters ||
      options.resumeChecks ||
      options.recoverPublication)
  )
    throw new Error(
      "--route-saved-state requires --issue and --repo with publication writers and cannot be combined with --recover-publication or --resume-checks"
    );
}

// `review --pr`: validates the request against the saved run record, then hands the existing review path a fresh task
// with the saved association as its source issue. Everything here is a read; a refusal throws before any lease.
async function prepareReview(args, { createWriters }) {
  const { pullRequest, runArguments } = parseReviewArguments(args);
  const options = parseOptions([
    ...runArguments,
    "--review-pr",
    String(pullRequest),
  ]);
  if (!options.repositoryPath) throw new Error("review requires --repo");
  const repositoryPath = resolve(options.repositoryPath);
  const stateDirectory = options.stateDir
    ? resolve(options.stateDir)
    : defaultStateDirectory();
  const taskId = newReviewTaskId(pullRequest);
  const writers = await createWriters({
    repositoryPath,
    issue: pullRequest,
    diagnosticsDirectory: resolve(stateDirectory, "diagnostics", taskId),
    closesIssue: undefined,
  });
  const { source, branch } = await prepareReviewRequest({
    pullRequest,
    taskId,
    tracker: writers.tracker,
    repository: repositorySlugOrUndefined(repositoryPath),
    stateDirectory,
  });
  options.branch = branch;
  if (source) options.sourceIssue = describeSourceIssue(source);
  return {
    options,
    request: { task: reviewTask({ taskId, pullRequest }), writers },
  };
}

async function runWithOptions(options, request, dependencies) {
  const summarizeInActions =
    (options.issue !== undefined || options.reviewPullRequest !== undefined) &&
    process.env.FACTORY_ACTIONS_SUMMARY === "1" &&
    process.env.GITHUB_ACTIONS === "true" &&
    Boolean(process.env.GITHUB_STEP_SUMMARY);
  let requestSummary;
  try {
    return await executeRun(options, request, {
      ...dependencies,
      summarizeInActions,
      setRequestSummary: (facts) => {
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
  options,
  request,
  {
    createWriters,
    createPhaseRunner,
    createActivityTracker,
    coordinatorIdentity,
    fetchIssue,
    reportProcessLifecycle,
    hostAccess,
    summarizeInActions,
    setRequestSummary,
  }
) {
  if (!request) {
    if (options.task && options.issue !== undefined)
      throw new Error("--task and --issue cannot be combined");
    if (!options.task && options.issue === undefined)
      throw new Error("--task or --issue is required");
  }
  if (options.issue !== undefined && options.sourceIssue !== undefined)
    throw new Error(
      "--source-issue cannot be combined with --issue (direct execution supplies its own source issue)"
    );
  if (options.issue !== undefined) options.implementFromMain = true;
  if (
    options.recoverPublication &&
    (!options.implementFromMain ||
      !options.repositoryPath ||
      options.noWriters ||
      options.resumeChecks ||
      !Number.isSafeInteger(options.issue) ||
      options.issue < 1)
  )
    throw new Error(
      "--recover-publication requires --issue and --repo with publication writers"
    );
  if (
    !Number.isInteger(options.deadlineMinutes) ||
    options.deadlineMinutes < 1 ||
    options.deadlineMinutes > 120
  ) {
    throw new Error("--deadline-minutes must be an integer from 1 to 120");
  }

  if (options.reviewPullRequest !== undefined) {
    if (
      !Number.isInteger(options.reviewPullRequest) ||
      options.reviewPullRequest < 1
    )
      throw new Error("--review-pr requires a pull request number");
    if (!options.repositoryPath) throw new Error("--review-pr requires --repo");
    if (options.noWriters)
      throw new Error(
        "--review-pr cannot be combined with --no-writers (the review publishes to the pull request)"
      );
    if (
      options.implementFromMain ||
      options.resumeChecks ||
      options.issue !== undefined
    ) {
      throw new Error(
        "--review-pr cannot be combined with --implement-from-main, --issue, or resume options"
      );
    }
  }
  if (
    options.implementFromMain &&
    (!options.repositoryPath || options.resumeChecks)
  ) {
    throw new Error(
      "--implement-from-main requires --repo and cannot be combined with resume options"
    );
  }
  if (
    options.implementFromMain &&
    !options.noWriters &&
    !Number.isInteger(options.issue)
  ) {
    throw new Error(
      "--implement-from-main requires --issue <number> (the report target), or --no-writers to skip all GitHub writes"
    );
  }
  if (
    !options.implementFromMain &&
    options.reviewPullRequest === undefined &&
    (options.issue !== undefined || options.noWriters)
  ) {
    throw new Error(
      "--issue and --no-writers apply only to --implement-from-main"
    );
  }
  if (options.branch && options.implementFromMain)
    throw new Error("--branch is not supported for implementation runs");
  // Keep closed fallback facts until the route is known. Errors still propagate to the CLI.
  const routingInputUnavailable = {
    route: "refuse",
    code: "routing-input-unavailable",
  };
  if (options.routeSavedState) setRequestSummary(routingInputUnavailable);
  // Only direct issue input names a source issue; a task name, text or report destination never does.
  const resolvedRepository =
    options.issue !== undefined
      ? repositorySlug(resolve(options.repositoryPath))
      : undefined;
  const stateDirectory = options.stateDir
    ? resolve(options.stateDir)
    : defaultStateDirectory();
  const recoveryTaskId =
    options.recoverPublication || options.routeSavedState
      ? issueTaskId(resolvedRepository.replaceAll("/", "-"), options.issue)
      : undefined;
  if (options.routeSavedState)
    setRequestSummary({ route: "refuse", code: "unavailable-record" });
  const savedRecord = recoveryTaskId
    ? await readSavedState(stateDirectory, recoveryTaskId)
    : undefined;
  let requestRoute;
  let routedTask;
  const fetchIssueTask = () =>
    taskFromIssue(
      {
        repo: resolvedRepository,
        issue: options.issue,
        noWriters: options.noWriters,
      },
      { fetchIssue }
    );
  if (options.routeSavedState) {
    requestRoute = routeImplementRequest(savedRecord);
    if (needsCurrentTask(requestRoute)) {
      setRequestSummary(routingInputUnavailable);
      routedTask = await fetchIssueTask();
      routedTask.input.head = resolveMainTip({
        repositoryPath: resolve(options.repositoryPath),
      });
      requestRoute = routeImplementRequest(savedRecord, { task: routedTask });
    }
    if (requestRoute.route === "refuse") {
      setRequestSummary(requestRoute);
      throw new Error(requestRoute.message);
    }
  }
  setRequestSummary(
    requestRoute?.route === "retry"
      ? {
          route: "retry",
          runId: executionRun(savedRecord, recoveryTaskId).runId,
          status: savedRecord.status,
          reason: requestRoute.basis,
          runNumber: (savedRecord.runNumber ?? 1) + 1,
        }
      : {
          route:
            requestRoute?.route ??
            (options.recoverPublication ? "recover-publication" : "first"),
        }
  );
  const savedPublication =
    options.recoverPublication || requestRoute?.route === "recover-publication"
      ? savedRecord
      : undefined;
  if (options.recoverPublication && savedPublication) {
    const problem = publicationRecoveryProblem(savedPublication);
    if (problem) {
      if (summarizeInActions)
        await writePublicationSummary({
          taskId: savedPublication.taskId,
          state: savedPublication,
          stoppedAt: "recovery admission",
          recoverability: retainedPublicationCommit(savedPublication),
          needsAttention:
            issueNeedsAttention(savedPublication) ||
            publicationNeedsOperator(savedPublication),
          next: "Inspect the saved run and restore retained storage if needed before requesting recovery again.",
          unattended: Boolean(hostAccess),
        });
      throw new Error(problem);
    }
  }
  const resumePublication = Boolean(savedPublication);
  if (
    resumePublication &&
    (options.runner !== "sandcastle" ||
      savedPublication.executionConfig?.runner !== "sandcastle")
  )
    throw new Error(
      "Publication recovery requires the Sandcastle runner and the saved check commands"
    );
  const suppliedTask = request
    ? request.task
    : savedPublication
      ? {
          id: recoveryTaskId,
          title: savedPublication.inputIdentity?.title,
          request: savedPublication.inputIdentity?.request,
          input: {
            head: savedPublication.inputIdentity?.head,
            comments: savedPublication.request?.comments,
          },
        }
      : (routedTask ??
        (options.issue !== undefined
          ? await fetchIssueTask()
          : await loadTask(resolve(options.task), {
              headOptional:
                options.implementFromMain ||
                options.reviewPullRequest !== undefined,
            })));
  // The one explicit source issue: direct --issue, or --source-issue and/or the task file's input.sourceIssue (which
  // must agree). A task name, text, PR number or report destination never supplies it.
  const sourceIssue = resolveSourceIssue({
    options,
    task: suppliedTask,
    resolvedRepository,
  });
  if (options.implementFromMain)
    options.branch = publicationBranch(suppliedTask.id);
  let task = suppliedTask;
  // Resolve the main tip once so the runner and the run record agree on the actual starting commit.
  const startingCommit =
    options.implementFromMain && !resumePublication
      ? (routedTask?.input.head ??
        resolveMainTip({ repositoryPath: resolve(options.repositoryPath) }))
      : undefined;
  const retryEnded = requestRoute?.route === "retry";
  if (startingCommit)
    task = { ...task, input: { ...task.input, head: startingCommit } };

  // The check and setup commands come from .factory.json at the run's starting commit, validated before any
  // writer, worktree or sandbox exists. A resume uses the commands saved with the run; runs using
  // the fixture runner without --repo use none.
  const loadConfig = async (commit) => ({
    ...(await loadFactoryConfig(
      { commit },
      {
        readFileAtCommit: gitFileReader({
          repositoryPath: resolve(options.repositoryPath),
        }),
      }
    )),
    commit,
  });
  let commands = { setup: [], checks: [], commit: null };
  const savedState =
    savedPublication ??
    (options.resumeChecks
      ? await readSavedState(stateDirectory, task.id)
      : undefined);
  const savedExecution = savedState?.executionConfig;
  options.modelSelection = resumePublication
    ? (savedExecution.modelSelection ?? null)
    : resolveModelSelection(options, {
        saved: savedExecution,
        recovery: Boolean(options.resumeChecks),
        historicalSelection: historicalCodexSelection(savedState),
      });
  if (options.modelSelection) {
    assertModelSelection(options.modelSelection);
    options.model = options.modelSelection.model;
  } else if (options.resumeChecks || resumePublication)
    options.model = savedExecution?.model;
  if (options.resumeChecks || resumePublication)
    commands = savedCommands(savedState, task.id);
  else if (options.repositoryPath && options.reviewPullRequest === undefined) {
    // --implement-from-main: the main tip; an explicit task: the task's head, which may not be here yet.
    if (!options.implementFromMain)
      ensureCommitAvailable(
        resolve(options.repositoryPath),
        task.input.head,
        "Task head",
        hostAccess
      );
    commands = await loadConfig(task.input.head);
  }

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
  let reviewPullRequest;
  if (options.reviewPullRequest !== undefined) {
    // The run starts from the pull request's current head, whatever it is now.
    const provenance = await prepareReviewRequest({
      tracker: writers.tracker,
      pullRequest: options.reviewPullRequest,
      taskId: task.id,
      repository: repositorySlugOrUndefined(resolve(options.repositoryPath)),
      stateDirectory,
    });
    reviewPullRequest = await resolveFactoryPullRequest({
      tracker: writers.tracker,
      number: options.reviewPullRequest,
    });
    reviewPullRequest.factoryOwned = provenance.factoryOwned;
    ensureCommitAvailable(
      resolve(options.repositoryPath),
      reviewPullRequest.head,
      "Pull request head",
      hostAccess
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
    commands = await loadConfig(comparison.targetTip);
  }
  const lifecycle = createProcessDiagnostics({
    diagnosticsDirectory: resolve(stateDirectory, "diagnostics", task.id),
    taskId: task.id,
  });
  lifecycle.record("run-started", {
    runner: options.runner,
    modelSelection: options.modelSelection,
    model: options.runner === "sandcastle" ? options.model : null,
  });
  let phaseRunner;
  try {
    phaseRunner = await createPhaseRunner(
      options,
      task,
      stateDirectory,
      commands.checks,
      commands.setup,
      {
        runId: lifecycle.runId,
        checksOnly: resumePublication,
        retry: retryEnded,
      }
    );
  } catch (error) {
    lifecycle.record("cli-error", {
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  const removeUncaughtReporter = reportProcessLifecycle
    ? installProcessReporters((event, details) =>
        lifecycle.record(event, details)
      )
    : () => {};
  const controller = new AbortController();
  const abort = (signalName) =>
    controller.abort(new Error(`Received ${signalName}`));
  const onInterrupt = () => {
    lifecycle.record("signal-received", { signal: "SIGINT" });
    abort("SIGINT");
  };
  const onTerminate = () => {
    lifecycle.record("signal-received", { signal: "SIGTERM" });
    abort("SIGTERM");
  };
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  const deadline = setTimeout(
    () => controller.abort(new Error("Run exceeded its deadline")),
    options.deadlineMinutes * 60_000
  );

  let state;
  let runError;
  try {
    state = await runTask(task, phaseRunner, stateDirectory, {
      coordinatorIdentity,
      signal: hostAccess
        ? AbortSignal.any([controller.signal, hostAccess.signal])
        : controller.signal,
      resumeChecks: options.resumeChecks,
      resumePublication,
      retryEnded,
      startFromMain: startingCommit
        ? { repositoryPath: resolve(options.repositoryPath) }
        : undefined,
      reviewPullRequest,
      // The model's commits live in the run's repository: the engine's range names the independent one, otherwise
      // the source repository (a legacy run's Sandcastle worktrees share its object store).
      hookGate:
        options.runner === "sandcastle"
          ? (range) =>
              checkCommitHooks({
                repositoryPath: resolve(options.repositoryPath),
                ...range,
              })
          : undefined,
      // Every new run (implementation, PR review, task file) executes every phase in an independent
      // repository pinned to the run's starting commit. Saved-run recovery reopens the recorded repository, and a
      // saved legacy run keeps its source-repository behavior.
      initializeRunRepository:
        options.runner === "sandcastle" &&
        !options.resumeChecks &&
        !resumePublication
          ? ({ startingCommit: pinned, taskId, record }) =>
              initializeRunRepository({
                sourcePath: resolve(options.repositoryPath),
                startingCommit: pinned,
                runId: lifecycle.runId,
                taskId,
                taskRef: `refs/heads/${options.branch}`,
                directory: runStorageDirectory({
                  stateDirectory,
                  taskId,
                  runId: lifecycle.runId,
                  retry: retryEnded,
                }),
                git: hostGit,
                record,
              })
          : undefined,
      // Recovery of a saved independent run reopens its recorded repository (never the source checkout).
      reopenRunRepository: (metadata, retainedRef) =>
        resumePublication
          ? reopenRunRepository(metadata, {
              git: hostGit,
              retainedRef,
              restoreTaskRef: true,
            })
          : reconcileRunRepository(metadata, { git: hostGit }),
      intervention: options.intervention,
      ...(writers
        ? {
            report: writers.report,
            publication: writers.publication,
            discussionReader: writers.discussionReader,
            writerIdentity: writers.identity,
          }
        : {}),
      // --no-writers: nothing is published; the report is kept in state and printed, identity recorded as none.
      ...(options.implementFromMain && options.noWriters
        ? { report: { local: true }, writerIdentity: { mode: "none" } }
        : {}),
      executionConfig: resumePublication
        ? savedExecution
        : {
            runner: options.runner,
            ...(options.resumeChecks &&
            Object.hasOwn(savedExecution ?? {}, "provider")
              ? { provider: savedExecution.provider }
              : {}),
            ...(!options.resumeChecks ||
            Object.hasOwn(savedExecution ?? {}, "modelSelection")
              ? { modelSelection: options.modelSelection }
              : {}),
            model: options.runner === "sandcastle" ? options.model : null,
            authDirectory:
              options.runner === "sandcastle" && options.codexHome
                ? resolve(options.codexHome)
                : null,
            repositoryPath: options.repositoryPath ?? null,
            branch: options.branch ?? null,
            checkCommands: commands.checks,
            setupCommands: commands.setup,
            factoryConfigCommit: commands.commit,
            deadlineMinutes: options.deadlineMinutes,
          },
      diagnosticsRunId: lifecycle.runId,
      observer: createLangfuseObserver({
        diagnostic: (message) => console.error(message),
      }),
      modelSelection: options.modelSelection,
      activity: issueActivity({
        options,
        writers,
        sourceIssue,
        createActivityTracker,
        unattended: Boolean(hostAccess),
      }),
    });
  } catch (error) {
    runError = error;
    lifecycle.record("run-error", {
      name: error instanceof Error ? error.name : "Error",
      message: errorExcerpt(errorMessageText(error)),
    });
    if (retryEnded && error instanceof RetryRefusal) {
      setRequestSummary({ route: "refuse", code: error.code });
      throw error;
    }
    // The engine persists a failed state before rethrowing, and links this invocation's run id into it once it has
    // accepted the record. A saved record that does not name this run id belongs to another execution (for example one
    // the engine refused to touch because it already exists): it is never printed as this attempt's result. Without
    // a record for this execution (a lease conflict, a refusal) only the error is printed.
    const saved = await readSavedState(stateDirectory, task.id);
    state = saved?.diagnosticsRunIds?.includes(lifecycle.runId)
      ? saved
      : undefined;
    if (!state) {
      lifecycle.record("cli-error", {
        name: error instanceof Error ? error.name : "Error",
        message: error instanceof Error ? error.message : String(error),
      });
      if (summarizeInActions)
        await writePublicationSummary({
          taskId: task.id,
          state: savedPublication,
          stoppedAt: "run admission",
          recoverability: retainedPublicationCommit(savedPublication),
          next: "Inspect the coordinator log and saved run on the factory host before submitting another request.",
          unattended: Boolean(hostAccess),
        });
      throw error;
    }
  } finally {
    clearTimeout(deadline);
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    removeUncaughtReporter();
  }
  if (retryEnded && state.retryOf)
    setRequestSummary({ route: "retry", ...savedRetryFacts(state) });
  console.log(
    JSON.stringify(
      describeEndedRun({
        state,
        stateDirectory,
        options,
        runId: lifecycle.runId,
      }),
      null,
      2
    )
  );
  if (state.report?.status === "not-published")
    console.log(`\n--- Run report (not published) ---\n\n${state.report.body}`);
  if (runError) {
    console.error(
      runError instanceof Error ? runError.message : String(runError)
    );
  }
  if (summarizeInActions)
    await writePublicationSummary({
      taskId: task.id,
      state,
      ...publicationSummary(state),
      unattended: Boolean(hostAccess),
    });
  const exitCode = runError
    ? exitCodeForStatus(state.status) || 1
    : exitCodeForStatus(state.status) ||
      (state.publicationNeedsAttention ? 1 : 0);
  lifecycle.record("run-ended", {
    exitCode,
    status: state.status,
    phase: state.currentPhase ?? null,
  });
  return exitCode;
}

function retainedPublicationCommit(state) {
  const intent = publicationIntent(state);
  if (!intent) return "could not be determined";
  if (
    state.runRepository?.currentHead !== state.currentHead ||
    (state.currentHead !== intent.commit &&
      state.currentHead !== state.publication?.commit)
  )
    return "unavailable for recovery";
  try {
    reopenRunRepository(state.runRepository, {
      git: hostGit,
      full: false,
      retainedRef:
        state.currentHead === intent.commit ? intent.retainedRef : undefined,
    });
    return "available";
  } catch {
    return "unavailable for recovery in the recorded run repository";
  }
}

function publicationSummary(state) {
  const recoverability = retainedPublicationCommit(state);
  if (state.publicationNeedsAttention)
    return {
      stoppedAt:
        state.failedPhase === "publication"
          ? "branch or draft pull request publication"
          : state.report?.status === "failed" &&
              state.publication?.pullRequest &&
              !state.failedPhase &&
              !state.failedStage
            ? "outcome reporting"
            : "checks before publication",
      recoverability,
      next:
        recoverability === "available" && !publicationRecoveryProblem(state)
          ? "Resolve the blocker in the coordinator log, then reapply agent:implement."
          : "Inspect the saved run and restore retained storage if needed before requesting recovery.",
    };
  const stoppedAt =
    state.failedPhase ?? state.failedStage ?? state.history?.at(-1)?.phase;
  const knownPhase = [
    "repository-initialization",
    "setup",
    "implementation",
    "checks",
    "correction",
    "review",
    "final-checks",
  ].includes(stoppedAt);
  return {
    stoppedAt: state.publicationRecovered
      ? "draft publication and outcome reporting"
      : state.status === "human-review"
        ? "completed"
        : knownPhase
          ? stoppedAt
          : "before completion",
    recoverability,
    next: state.publicationRecovered
      ? "Request Review on the draft pull request."
      : state.status === "human-review"
        ? "See the pull request for the outcome."
        : "Inspect the coordinator log for the saved outcome.",
  };
}

function resolveSourceIssue({ options, task, resolvedRepository }) {
  if (options.issue !== undefined)
    return normalizeSourceIssue({
      repo: resolvedRepository,
      issue: options.issue,
    });
  const fromTask = taskSourceIssue(task);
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

const commandUsage = (usage) =>
  usage.replace("Usage: node coordinator/cli.mjs ", "");

function repositorySlugOrUndefined(repositoryPath) {
  try {
    return repositorySlug(repositoryPath);
  } catch {
    return undefined;
  }
}

async function writeReviewRefusalSummary(refusal) {
  if (
    process.env.FACTORY_ACTIONS_SUMMARY !== "1" ||
    process.env.GITHUB_ACTIONS !== "true" ||
    !process.env.GITHUB_STEP_SUMMARY
  )
    return;
  await appendFile(
    process.env.GITHUB_STEP_SUMMARY,
    `## Review request\n\nRefusal: \`${refusal.code}\`\nNext action: inspect the pull request eligibility and reapply agent:review if appropriate.\n`
  ).catch(() => console.error("Could not write the Review request summary"));
}

// The issue-activity request for the engine. Labels are enabled only for a run with an explicit source issue, writers
// (or a transport built for the source repository) and a real runner; every other run saves and prints a visible
// skip. The tracker is built lazily, so a skipped run never looks up a credential for it.
function issueActivity({
  options,
  writers,
  sourceIssue: source,
  createActivityTracker,
  unattended,
}) {
  const skipReason = options.noWriters
    ? "no-writers"
    : options.runner === "fixture"
      ? "fixture"
      : undefined;
  let built;
  return {
    ...(source ? { source } : {}),
    ...(options.issue !== undefined ? { clearAttention: true } : {}),
    ...(skipReason ? { skipReason } : {}),
    unattended,
    // One transport serves the add and the removal; a failed construction is never cached.
    createTracker: async (effective) => {
      built ??= Promise.resolve(
        buildTracker(effective?.source ?? source)
      ).catch((error) => {
        built = undefined;
        throw error;
      });
      return built;
    },
    canonicalDirectory: defaultStateDirectory(),
    warn: (message) => console.error(message),
  };
  function buildTracker(target) {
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
    return createActivityTracker({ repo: target.repo, issue: target.issue });
  }
}

// Status observes only process existence and start time; never capture arguments or environment.
function observeStatusProcess(pid) {
  try {
    const start = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const time = Date.parse(start);
    return {
      exists: Boolean(start),
      startedAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
    };
  } catch {
    return { exists: null, startedAt: null };
  }
}

async function readSavedState(stateDirectory, taskId) {
  try {
    return JSON.parse(
      await readFile(resolve(stateDirectory, `${taskId}.json`), "utf8")
    );
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

// A clean recorded coordinator revision with this exact runner blob proves Codex-only
// execution. Unknown revisions (and dirty code) prove nothing. No saved record is rewritten.
function historicalCodexSelection(state) {
  if (
    state?.executionConfig?.modelSelection ||
    state?.executionConfig?.runner !== "sandcastle" ||
    typeof state.executionConfig.model !== "string" ||
    !state.executionConfig.model.trim() ||
    state.coordinatorIdentity?.dirty !== false ||
    !/^[a-f0-9]{40}$/u.test(state.coordinatorIdentity?.commit ?? "")
  )
    return null;
  try {
    const blob = execFileSync(
      "git",
      [
        "rev-parse",
        "--verify",
        `${state.coordinatorIdentity.commit}:coordinator/sandcastle-runner.mjs`,
      ],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: gitChildEnv(),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }
    ).trim();
    // Codex-only runner shipped at the #163 integration baseline.
    return blob === "bd5b0a8c01b071076765c0398393a7d2a9f75003"
      ? { provider: "codex", model: state.executionConfig.model }
      : null;
  } catch {
    return null;
  }
}

function parseOptions(args) {
  const options = {
    runner: "fixture",
    deadlineMinutes: 15,
  };
  const setters = new Map([
    ["--task", (value) => (options.task = value)],
    ["--state-dir", (value) => (options.stateDir = value)],
    ["--runner", (value) => (options.runner = value)],
    ["--repo", (value) => (options.repositoryPath = value)],
    ["--issue", (value) => (options.issue = Number(value))],
    ["--source-issue", (value) => (options.sourceIssue = value)],
    ["--branch", (value) => (options.branch = value)],
    ["--model", (value) => (options.model = value)],
    ["--provider", (value) => (options.provider = value)],
    ["--codex-home", (value) => (options.codexHome = value)],
    ["--claude-token-file", (value) => (options.claudeTokenFile = value)],
    [
      "--deadline-minutes",
      (value) => (options.deadlineMinutes = Number(value)),
    ],
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option === "--resume-checks") {
      options.resumeChecks = true;
      continue;
    }
    if (option === "--recover-publication") {
      options.recoverPublication = true;
      continue;
    }
    if (option === "--route-saved-state") {
      options.routeSavedState = true;
      continue;
    }
    if (option === "--review-pr") {
      const value = args[index + 1];
      if (!value || value.startsWith("--"))
        throw new Error("--review-pr requires a pull request number");
      options.reviewPullRequest = Number(value);
      index += 1;
      continue;
    }
    if (option === "--no-writers") {
      options.noWriters = true;
      continue;
    }
    if (option === "--implement-from-main") {
      options.implementFromMain = true;
      continue;
    }
    if (option === "--intervention") {
      const value = args[index + 1];
      if (!value || value.startsWith("--"))
        throw new Error("--intervention requires a short operator note");
      options.intervention = value;
      index += 1;
      continue;
    }
    const setOption = setters.get(option);
    if (!setOption) throw new Error(`Unknown option: ${option}`);
    const value = args[index + 1];
    if (!value || value.startsWith("--"))
      throw new Error(`${option} requires a value`);
    setOption(value);
    index += 1;
  }
  return options;
}

// The commands saved with a checks-failed run. A state from before .factory.json (no `setupCommands`) is refused,
// and so is one that records no check commands.
function savedCommands(saved, taskId) {
  if (!saved)
    throw new Error(`No saved checks-failed state exists for task ${taskId}`);
  if (saved.executionConfig?.readinessOnly === true)
    throw new Error(
      "Saved readiness-only runs cannot be resumed; start a new run or abandon the saved execution"
    );
  const { checkCommands, setupCommands, factoryConfigCommit } =
    saved.executionConfig ?? {};
  if (!Array.isArray(setupCommands))
    throw new Error(
      `Saved state for task ${taskId} predates .factory.json and records no setup commands; --resume-checks cannot use it`
    );
  if (!Array.isArray(checkCommands))
    throw new Error(
      `Saved state for task ${taskId} records no check commands; --resume-checks cannot use it`
    );
  return {
    setup: setupCommands,
    checks: checkCommands,
    commit: factoryConfigCommit ?? null,
  };
}

// The commit is in the source checkout, fetched from origin when it is not; otherwise a clear error, not a raw
// git failure from whatever reads it first.
function ensureCommitAvailable(
  repositoryPath,
  commit,
  label = "Commit",
  access
) {
  try {
    execFileSync("git", ["cat-file", "-e", `${commit}^{commit}`], {
      cwd: repositoryPath,
      env: gitChildEnv(),
      stdio: "ignore",
    });
  } catch {
    try {
      access?.assertActive(repositoryPath);
      execFileSync(
        "git",
        [
          "fetch",
          ...(access ? ["--no-recurse-submodules"] : []),
          "origin",
          commit,
        ],
        {
          cwd: repositoryPath,
          env: gitChildEnv({ ...process.env, ...access?.env }),
          stdio: "ignore",
        }
      );
    } catch {
      if (access) throw access.reject();
      throw new Error(
        `${label} ${commit} is not available in ${repositoryPath} and could not be fetched from origin`
      );
    }
  }
}

export async function makePhaseRunner(
  options,
  task,
  stateDirectory,
  checks,
  setup,
  correlation = {}
) {
  if (options.runner === "fixture") return new FixturePhaseRunner();
  if (options.runner !== "sandcastle")
    throw new Error(`Unknown runner: ${options.runner}`);
  const { SandcastlePhaseRunner } = await import("./sandcastle-runner.mjs");
  return new SandcastlePhaseRunner({
    task,
    repositoryPath: options.repositoryPath,
    branch: options.branch,
    model: options.model,
    modelSelection: options.modelSelection,
    checksOnly: correlation.checksOnly,
    codexHome: options.codexHome,
    claudeTokenFile: options.claudeTokenFile,
    checks,
    setup,
    runId: correlation.runId,
    exploration: options.exploration,
    runRepository: options.runRepository,
    recordTaskWorkspace: correlation.recordTaskWorkspace,
    diagnosticsDirectory: resolve(stateDirectory, "diagnostics", task.id),
    cacheDirectory: resolve(stateDirectory, "cache", task.id),
    runtimeDirectory: runStorageDirectory({
      stateDirectory,
      taskId: task.id,
      runId: correlation.runId,
      retry: correlation.retry,
    }),
    deadlineMinutes: options.deadlineMinutes,
  });
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2), { reportProcessLifecycle: true }).then(
    (exitCode) => {
      if (exitCode !== undefined) process.exitCode = exitCode;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  );
}
