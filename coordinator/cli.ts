#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openWriterSession } from "./writer-session.ts";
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
import {
  createActivityTracker as createProductionActivityTracker,
  createGhRunner,
  createImplementationWriters,
} from "./gh.ts";
import { REVIEW_USAGE, ReviewRefusal } from "./review-request.mjs";
import { runStorageDirectory } from "./run-storage-directory.ts";
import {
  parseOptions,
  validateRouteFlagUsage,
  type CliOptions,
} from "./cli-options.ts";
import type { MainDependencies } from "./cli-dependencies.ts";
import type { PhaseCorrelation } from "./execution-inputs.ts";
import {
  prepareReview,
  writeReviewRefusalSummary,
} from "./review-admission.ts";
import { runWithOptions } from "./cli/run-path.ts";

// The checkout refresh's session (`scripts/factory-checkout-refresh.ts`), the only caller: the App token's permissions
// are Contents read only. It is not a coordinator command, so `main` and the forwarded receiver can never select it.
// `args` are `--repo <checkout>` and the three `--writer-app-*` flags.
export function openRefreshSession(
  args: string[],
  {
    gh = createGhRunner(),
    fetch = globalThis.fetch,
  }: Pick<MainDependencies, "gh" | "fetch"> = {}
) {
  return openWriterSession(["--unattended", ...args], {
    gh,
    fetch,
    refresh: true,
    stateDirectory: defaultStateDirectory(),
  });
}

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
    fetch = globalThis.fetch,
  }: MainDependencies = {}
) {
  let routedOptions: CliOptions | undefined;
  const session = await openWriterSession(args, {
    gh,
    fetch,
    stateDirectory: defaultStateDirectory(),
    preflight: ([command, ...commandArgs]: string[]) => {
      if (command !== "run" || !commandArgs.includes("--route-saved-state"))
        return;
      routedOptions = parseOptions(commandArgs);
      validateRouteFlagUsage(routedOptions);
    },
  });
  args = session.args;
  const hostAccess = session.gitAccess;
  const writerToken = hostAccess ? session.secrets()[0] : undefined;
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
        writerToken
      ));
  // Until #836 the factories take their old parameters; only the GitHub App session binds them.
  if (session.mode === "github-app") {
    const identity = await session.identity();
    const bind =
      <Options, Result>(factory: (options: Options) => Result) =>
      (options: Options) =>
        factory({
          ...options,
          env: { FACTORY_WRITER_TOKEN: writerToken },
          gh: session.gh,
          strictIdentity: true,
          access: hostAccess,
          // A writer source that establishes its own identity (the GitHub App's bot); no login lookup.
          identity,
        });
    createWriters = bind(createWriters);
    createActivityTracker = bind(createActivityTracker);
    createExploreGithub = bind(createExploreGithub ?? productionExploreGithub);
    fetchIssue = issueFetcher(session.gh);
  }
  if (args[0] === "status")
    return runStatusCommand(args.slice(1), { observeProcess });
  if (args[0] === "abandon") return runAbandonCommand(args.slice(1));
  if (args[0] === "explore")
    return runExploreCommand(args.slice(1), {
      createPhaseRunner,
      createExploreGithub,
      hostAccess,
    });
  if (args[0] === "review") {
    let prepared;
    try {
      prepared = await prepareReview(args.slice(1), {
        createWriters,
        fetchIssue,
      });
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
      `Usage: node coordinator/cli.ts run --task <task.json> [options] | ${commandUsage(REVIEW_USAGE)} | explore --repo <checkout> --issue <number> --model <model> [--provider codex --codex-home <auth directory> | --provider claude --claude-token-file <private file>] [options] | ${commandUsage(ABANDON_USAGE)} | explore publish --repo <checkout> --issue <number> --run-id <saved run> [--state-dir <path>]`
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
    diffBase: correlation.diffBase,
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
  main(process.argv.slice(2), {
    reportProcessLifecycle: true,
  }).then(
    (exitCode) => {
      if (exitCode !== undefined) process.exitCode = exitCode;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  );
}
