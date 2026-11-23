#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writerAccess } from "./writer-access.mjs";
import { writeRequestSummary } from "./actions-summary.mjs";
import {
  createExploreGithub as productionExploreGithub,
  runExploreCommand,
} from "./explore.mjs";
import { FixturePhaseRunner } from "./fixture-runner.mjs";
import { defaultStateDirectory } from "./engine.mjs";

import { runStatusCommand } from "./status.mjs";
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
} from "./cli-options.ts";
import { resolveExecutionInputs } from "./execution-inputs.ts";
import {
  createRunWriters,
  prepareReview,
  resolveReviewPullRequest,
  writeReviewRefusalSummary,
} from "./review-admission.ts";
import { admitRun } from "./run-admission.ts";
import { executeAdmittedRun } from "./run-execution.ts";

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
  validateRunOptions(options, { hasRequest: Boolean(request) });
  let {
    task,
    savedPublication,
    resumePublication,
    retryEnded,
    startingCommit,
    sourceIssue,
    stateDirectory,
  } = await admitRun(options, request, {
    fetchIssue,
    setRequestSummary,
    summarizeInActions,
    hostAccess,
  });

  let { commands, savedExecution } = await resolveExecutionInputs({
    options,
    task,
    savedPublication,
    resumePublication,
    stateDirectory,
    hostAccess,
  });

  const writers = await createRunWriters({
    options,
    request,
    task,
    stateDirectory,
    createWriters,
  });
  let reviewPullRequest = ({ task, commands } = await resolveReviewPullRequest({
    options,
    request,
    task,
    commands,
    writers,
    stateDirectory,
    hostAccess,
  })).reviewPullRequest;
  return executeAdmittedRun(
    {
      task,
      savedPublication,
      resumePublication,
      retryEnded,
      startingCommit,
      sourceIssue,
      stateDirectory,
    },
    { options, commands, savedExecution, writers, reviewPullRequest },
    {
      createPhaseRunner,
      createActivityTracker,
      coordinatorIdentity,
      reportProcessLifecycle,
      hostAccess,
      summarizeInActions,
      setRequestSummary,
    }
  );
}

const commandUsage = (usage) =>
  usage.replace("Usage: node coordinator/cli.mjs ", "");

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
