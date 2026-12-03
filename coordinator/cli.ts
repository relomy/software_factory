#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writerAccess } from "./writer-access.mjs";
import { writeRequestSummary } from "./actions-summary.mjs";
import {
  createExploreGithub as productionExploreGithub,
  runExploreCommand,
} from "./explore.ts";
import { FixturePhaseRunner } from "./fixture-runner.mjs";
import { defaultStateDirectory } from "./engine.ts";
import { issueFetcher } from "./issue-fetcher.ts";

import { runStatusCommand } from "./status.mjs";
import { observeStatusProcess } from "./status-process.ts";
import { ABANDON_USAGE, runAbandonCommand } from "./abandon.mjs";
import { REPAIR_USAGE, runRepairActivityCommand } from "./activity-repair.mjs";
import {
  createActivityTracker as createProductionActivityTracker,
  createGhRunner,
  createImplementationWriters,
} from "./gh.mjs";
import { REVIEW_USAGE, ReviewRefusal } from "./review-request.mjs";
import { runStorageDirectory } from "./run-storage-directory.mjs";
import {
  parseOptions,
  validateRouteFlagUsage,
  validateRunOptions,
  type CliOptions,
} from "./cli-options.ts";
import type {
  MainDependencies,
  MainRunDependencies,
  RunDependencies,
} from "./cli-dependencies.ts";
import {
  resolveExecutionInputs,
  type PhaseCorrelation,
} from "./execution-inputs.ts";
import {
  createRunWriters,
  prepareReview,
  resolveReviewPullRequest,
  writeReviewRefusalSummary,
} from "./review-admission.ts";
import { admitRun } from "./run-admission.ts";
import { executeAdmittedRun } from "./run-execution.ts";

type Prepared = Awaited<ReturnType<typeof prepareReview>>;

// Resolves to the process exit code. `createWriters` and `createPhaseRunner` are the injectable seams
// (GitHub writers and the phase runner); the defaults are the production adapters.
// Workflow fixtures may pin `coordinatorIdentity`; omission retains the engine's real checkout capture.
export async function main(
  args: string[],
  {
    createWriters = createImplementationWriters,
    createPhaseRunner: injectedPhaseRunner,
    createExploreGithub,
    createActivityTracker = createProductionActivityTracker,
    gh = createGhRunner(),
    fetchIssue = issueFetcher(gh),
    reportProcessLifecycle = false,
    observeProcess = observeStatusProcess,
    coordinatorIdentity,
  }: MainDependencies = {}
) {
  let routedOptions: CliOptions | undefined;
  const session = await writerAccess(args, {
    gh,
    stateDirectory: defaultStateDirectory(),
    preflight: ([command, ...commandArgs]: string[]) => {
      if (command !== "run" || !commandArgs.includes("--route-saved-state"))
        return;
      routedOptions = parseOptions(commandArgs);
      validateRouteFlagUsage(routedOptions);
    },
  });
  args = session.args;
  const hostAccess = session.access;
  const createPhaseRunner: NonNullable<MainDependencies["createPhaseRunner"]> =
    injectedPhaseRunner ??
    ((options, task, directory, checks, setup, correlation) =>
      makePhaseRunner(
        options,
        task,
        directory,
        checks,
        setup,
        correlation,
        session.env?.FACTORY_WRITER_TOKEN
      ));
  if (session.gh) {
    const bind =
      <Options, Result>(factory: (options: Options) => Result) =>
      (options: Options) =>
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
    fetchIssue = issueFetcher(session.gh);
  }
  if (args[0] === "status")
    return runStatusCommand(args.slice(1), { observeProcess });
  if (args[0] === "abandon") return runAbandonCommand(args.slice(1));
  if (args[0] === "repair-activity")
    return runRepairActivityCommand(args.slice(1), {
      createTracker: ({ source }: { source: { repo: string } }) =>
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
      `Usage: node coordinator/cli.ts run --task <task.json> [options] | ${commandUsage(REVIEW_USAGE)} | explore --repo <checkout> --issue <number> --model <model> [--provider codex --codex-home <auth directory> | --provider claude --claude-token-file <private file>] [options] | ${commandUsage(REPAIR_USAGE)} | ${commandUsage(ABANDON_USAGE)} | explore publish --repo <checkout> --issue <number> --run-id <saved run> [--state-dir <path>]`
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

async function runWithOptions(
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

  const { commands, savedExecution } = await resolveExecutionInputs({
    ...admitted,
    options,
    hostAccess,
  });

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
    { ...admitted, task: resolved.task },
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
const commandUsage = (usage: string) =>
  usage.replace("Usage: node coordinator/cli.ts ", "");

export async function makePhaseRunner(
  options: CliOptions & { exploration?: boolean; runRepository?: unknown },
  task: { id: string },
  stateDirectory: string,
  checks: unknown,
  setup: unknown[],
  correlation: PhaseCorrelation = {},
  writerToken?: string
) {
  if (options.runner === "fixture") return new FixturePhaseRunner();
  if (options.runner !== "sandcastle")
    throw new Error(`Unknown runner: ${options.runner}`);
  const { sandcastleRunner } = await import("./browser-review-runner.ts");
  return sandcastleRunner(options, stateDirectory, {
    task,
    repositoryPath: options.repositoryPath,
    branch: options.branch,
    model: options.model,
    modelSelection: options.modelSelection,
    checksOnly: correlation.checksOnly,
    codexHome: options.codexHome,
    claudeTokenFile: options.claudeTokenFile,
    checks: checks as string[],
    setup,
    writerToken,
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
