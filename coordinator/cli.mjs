#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { gitChildEnv } from "./git-env.mjs";
import { describeEndedRun, exitCodeForStatus } from "./cli-output.mjs";
import { FixturePhaseRunner } from "./fixture-runner.mjs";
import {
  defaultStateDirectory,
  loadTask,
  resolveMainTip,
  runTask,
} from "./engine.mjs";
import { checkCommitHooks } from "./hook-gate.mjs";
import { runReadinessCommand } from "./readiness.mjs";
import { createImplementationWriters } from "./gh.mjs";
import { resolveFactoryPullRequest } from "./publication.mjs";

async function main(args) {
  if (args[0] === "readiness") return runReadinessCommand(args.slice(1));
  if (args[0] !== "run") {
    throw new Error(
      "Usage: node coordinator/cli.mjs run --task <task.json> [options] | readiness [publish] --repo <checkout> --issue <number> [options]"
    );
  }
  const options = parseOptions(args.slice(1));
  if (!options.task) throw new Error("--task is required");
  if (options.readinessOnly && options.resumeChecks)
    throw new Error("--readiness-only cannot be combined with --resume-checks");
  if (options.retrySetup && (!options.readinessOnly || options.resumeChecks))
    throw new Error(
      "--retry-setup requires --readiness-only and cannot be combined with --resume-checks"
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
      options.readinessOnly ||
      options.resumeChecks ||
      options.retrySetup ||
      options.issue !== undefined
    ) {
      throw new Error(
        "--review-pr cannot be combined with --implement-from-main, --issue, readiness, or resume options"
      );
    }
  }
  if (
    options.implementFromMain &&
    (!options.repositoryPath ||
      options.readinessOnly ||
      options.resumeChecks ||
      options.retrySetup)
  ) {
    throw new Error(
      "--implement-from-main requires --repo and cannot be combined with readiness, resume, or continuation options"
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
  const suppliedTask = await loadTask(resolve(options.task), {
    headOptional:
      options.implementFromMain || options.reviewPullRequest !== undefined,
  });
  let task = suppliedTask;
  // Resolve the main tip once so the runner and the run record agree on the actual starting commit.
  const startingCommit = options.implementFromMain
    ? resolveMainTip({ repositoryPath: resolve(options.repositoryPath) })
    : undefined;
  if (startingCommit)
    task = { ...task, input: { ...task.input, head: startingCommit } };
  const stateDirectory = options.stateDir
    ? resolve(options.stateDir)
    : defaultStateDirectory();

  // Writers: explicit FACTORY_WRITER_TOKEN when set, otherwise the operator's current gh identity (recorded in the run).
  // A PR-head run reports to the pull request itself.
  const reportIssue = options.reviewPullRequest ?? options.issue;
  const writers =
    (options.implementFromMain || options.reviewPullRequest !== undefined) &&
    !options.noWriters
      ? await createImplementationWriters({
          repositoryPath: resolve(options.repositoryPath),
          issue: reportIssue,
          // Only an implementation run's source issue is closed on merge; a PR-head run reports to the PR itself.
          closesIssue: options.implementFromMain ? options.issue : undefined,
        })
      : undefined;
  let reviewPullRequest;
  if (options.reviewPullRequest !== undefined) {
    // The run starts from the pull request's current head, whatever it is now.
    reviewPullRequest = await resolveFactoryPullRequest({
      tracker: writers.tracker,
      number: options.reviewPullRequest,
    });
    ensureCommitAvailable(
      resolve(options.repositoryPath),
      reviewPullRequest.head
    );
    task = { ...task, input: { ...task.input, head: reviewPullRequest.head } };
  }
  const phaseRunner = await makePhaseRunner(options, task, stateDirectory);
  const controller = new AbortController();
  const abort = (signalName) =>
    controller.abort(new Error(`Received ${signalName}`));
  const onInterrupt = () => abort("SIGINT");
  const onTerminate = () => abort("SIGTERM");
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
      signal: controller.signal,
      resumeChecks: options.resumeChecks,
      retrySetup: options.retrySetup,
      startFromMain: startingCommit
        ? { repositoryPath: resolve(options.repositoryPath) }
        : undefined,
      readinessOnly: options.readinessOnly,
      reviewPullRequest,
      // The model's commits live in the source repository (Sandcastle worktrees share its object store).
      hookGate:
        options.runner === "sandcastle"
          ? (range) =>
              checkCommitHooks({
                repositoryPath: resolve(options.repositoryPath),
                ...range,
              })
          : undefined,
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
      executionConfig: {
        runner: options.runner,
        model: options.runner === "sandcastle" ? options.model : null,
        authDirectory:
          options.runner === "sandcastle" && options.codexHome
            ? resolve(options.codexHome)
            : null,
        repositoryPath: options.repositoryPath ?? null,
        branch: options.branch ?? null,
        checkCommands: options.checks,
        readinessOnly: options.readinessOnly,
        deadlineMinutes: options.deadlineMinutes,
      },
    });
  } catch (error) {
    runError = error;
    // The engine persists a failed state before rethrowing; without one (for example a lease conflict) only the error is printed.
    state = await readSavedState(stateDirectory, task.id);
    if (!state) throw error;
  } finally {
    clearTimeout(deadline);
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
  console.log(
    JSON.stringify(
      describeEndedRun({ state, stateDirectory, options }),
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
  process.exitCode = runError
    ? exitCodeForStatus(state.status) || 1
    : exitCodeForStatus(state.status);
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

function parseOptions(args) {
  const options = {
    runner: "fixture",
    deadlineMinutes: 15,
    checks: [],
    readinessOnly: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option === "--resume-checks") {
      options.resumeChecks = true;
      continue;
    }
    if (option === "--retry-setup") {
      options.retrySetup = true;
      continue;
    }
    if (option === "--readiness-only") {
      options.readinessOnly = true;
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
    const value = args[index + 1];
    if (!value || value.startsWith("--"))
      throw new Error(`${option} requires a value`);
    if (option === "--task") options.task = value;
    else if (option === "--state-dir") options.stateDir = value;
    else if (option === "--runner") options.runner = value;
    else if (option === "--repo") options.repositoryPath = value;
    else if (option === "--issue") options.issue = Number(value);
    else if (option === "--branch") options.branch = value;
    else if (option === "--model") options.model = value;
    else if (option === "--codex-home") options.codexHome = value;
    else if (option === "--check") options.checks.push(value);
    else if (option === "--deadline-minutes")
      options.deadlineMinutes = Number(value);
    else throw new Error(`Unknown option: ${option}`);
    index += 1;
  }
  return options;
}

function ensureCommitAvailable(repositoryPath, commit) {
  try {
    execFileSync("git", ["cat-file", "-e", `${commit}^{commit}`], {
      cwd: repositoryPath,
      env: gitChildEnv(),
      stdio: "ignore",
    });
  } catch {
    execFileSync("git", ["fetch", "origin", commit], {
      cwd: repositoryPath,
      env: gitChildEnv(),
      stdio: "ignore",
    });
  }
}

async function makePhaseRunner(options, task, stateDirectory) {
  if (options.runner === "fixture") return new FixturePhaseRunner();
  if (options.runner !== "sandcastle")
    throw new Error(`Unknown runner: ${options.runner}`);
  const { SandcastlePhaseRunner } = await import("./sandcastle-runner.mjs");
  return new SandcastlePhaseRunner({
    task,
    repositoryPath: options.repositoryPath,
    branch: options.branch,
    model: options.model,
    codexHome: options.codexHome,
    checks: options.checks,
    readOnly: options.readinessOnly,
    diagnosticsDirectory: resolve(stateDirectory, "diagnostics", task.id),
    cacheDirectory: resolve(stateDirectory, "cache", task.id),
    runtimeDirectory: resolve(stateDirectory, "runtime", task.id),
    deadlineMinutes: options.deadlineMinutes,
  });
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
