import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { admitActivity, savedSourceAssociation } from "./activity.ts";
import { hostGit } from "./host-git.ts";
import { captureCoordinatorIdentity } from "./coordinator-identity.ts";
import { persist } from "./run-persistence.ts";
import { cleanUpRun } from "./run-cleanup.ts";
import { defaultStateDirectory } from "./state-directory.ts";
import { driveRun } from "./drive-run.ts";
import { seedRun } from "./run-start.ts";
import { automaticReviews } from "./run-outcome.ts";
import { acquireLease, releaseLease, WAIT_FOR_PRUNE } from "./lease.ts";
import { requireHead, validateTask } from "./task-validation.ts";
import { parseTaskFile } from "./task-file.ts";
import {
  assertRunModes,
  resolveExecutionConfig,
} from "./run-task-preparation.ts";
import { resumeOrStartRun } from "./saved-run-resume.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import type {
  PhaseRunner,
  RunTaskInput,
  RunTaskOptions,
} from "./run-task-types.ts";

export { defaultStateDirectory };

export async function loadTask(
  taskPath: string,
  { headOptional = false } = {},
) {
  return parseTaskFile(JSON.parse(await readFile(taskPath, "utf8")), {
    headOptional,
  });
}

interface ExecFailure extends Error {
  stderr?: { toString(): string };
}

export function resolveMainTip({ repositoryPath }: { repositoryPath: string }) {
  const ref = "main"; // No arbitrary baseline selector.
  try {
    return requireHead(
      hostGit(
        repositoryPath,
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${ref}^{commit}`,
      ),
      "main tip",
    );
  } catch (error) {
    // oxlint-disable-next-line eslint/preserve-caught-error -- Retain the existing Git failure summary without attaching raw subprocess output.
    throw new Error(
      `Cannot resolve ${ref} to a commit in ${repositoryPath}: ${(error as ExecFailure).stderr?.toString().trim() || (error as Error).message}`,
    );
  }
}

// Returns the saved run once it has ended; a run that fails throws instead.
export async function runTask(
  task: RunTaskInput,
  phaseRunner: PhaseRunner,
  stateDirectory = defaultStateDirectory(),
  options: RunTaskOptions = {},
): Promise<SavedRun> {
  const {
    signal,
    startFromMain,
    retryEnded = false,
    resumeChecks = false,
    resumePublication = false,
    intervention,
    publication,
    discussionReader,
    writerIdentity,
    reviewPullRequest,
    hookGate,
    initializeRunRepository,
    reopenRunRepository,
    diagnosticsRunId,
    activity: activityRequest,
  } = options;
  assertRunModes(options);
  const coordinatorIdentity =
    options.coordinatorIdentity ?? (await captureCoordinatorIdentity());
  const { executionConfig } = resolveExecutionConfig(options);
  if (reviewPullRequest)
    task = {
      ...task,
      input: {
        ...task.input,
        head: requireHead(reviewPullRequest.head, "pull request head"),
      },
    };
  validateTask(task, { headOptional: Boolean(startFromMain) });
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const statePath = join(stateDirectory, `${task.id}.json`);
  // The repository the run's activity is about: a Review's pull request, else the source issue, else (a resume that
  // names none) the source its saved run carries. None takes the whole directory.
  const suppliedRepository =
    activityRequest?.target?.repo ?? activityRequest?.source?.repo;
  const savedRepository = async () =>
    activityRequest && !suppliedRepository
      ? (
          await savedSourceAssociation(statePath, task.id).catch(
            () => undefined,
          )
        )?.repo
      : undefined;
  const leaseRepository = suppliedRepository ?? (await savedRepository());
  const lock = await acquireLease(stateDirectory, task.id, leaseRepository, {
    ...WAIT_FOR_PRUNE,
    signal,
  });
  // The lease is for the repository read before it was taken: refuse if the saved run's repository moved since.
  if (
    (await savedRepository()) !==
    (suppliedRepository ? undefined : leaseRepository)
  ) {
    await releaseLease(lock, task.id);
    throw new Error(
      `The saved source repository of task ${task.id} changed while its lease was being taken; run it again`,
    );
  }
  let activity: Awaited<ReturnType<typeof admitActivity>> | undefined;
  let state: SavedRun | undefined;
  let refused = false;
  // Observers receive only closed lifecycle facts and never decide execution.
  const observe = (kind: string, facts: object) => {
    try {
      Promise.resolve(options.observer?.[kind]?.(facts)).catch(() => {});
    } catch {}
  };
  // The record's own list, which a saved run may not have (or may hold `null` entries in) when it was written.
  const diagnosticsRunIds = (): readonly unknown[] =>
    Array.isArray(state?.diagnosticsRunIds) ? state.diagnosticsRunIds : [];
  const observationIdentity = () => ({
    runId: diagnosticsRunIds().find(
      (id) =>
        typeof id === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id,
        ),
    ),
    invocationId: diagnosticsRunId,
    invocationKind: resumeChecks || resumePublication ? "recovery" : "initial",
  });
  const phaseObservation = (phase: string, attempt: number | undefined) =>
    typeof options.observer?.detail === "function"
      ? (facts: object) =>
          observe("detail", {
            ...facts,
            ...observationIdentity(),
            phase,
            attempt,
          })
      : undefined;

  try {
    // Issue activity: scope and admission are decided under the lease, before anything is saved or accepted.
    if (activityRequest)
      activity = await admitActivity({
        activity: activityRequest,
        stateDirectory,
        taskId: task.id,
        statePath,
        persist,
      });
    let startingCommit;
    if (startFromMain) {
      // A new implementation run starts from the main tip resolved now, never from prior worktrees or edits.
      startingCommit = resolveMainTip(startFromMain);
      if (task.input.head !== undefined && task.input.head !== startingCommit) {
        throw new Error(
          `Task head ${task.input.head} is not the current main tip ${startingCommit}; main moved since it was resolved`,
        );
      }
      task = { ...task, input: { ...task.input, head: startingCommit } };
    }
    state = await resumeOrStartRun({
      task,
      statePath,
      stateDirectory,
      resumeChecks,
      coordinatorIdentity,
      executionConfig,
      intervention,
      reopenRunRepository,
      suppliedSource: activityRequest?.source,
      suppliedCheckout: startFromMain?.repositoryPath,
      suppliedTarget: activity?.requestedTarget,
      resumePublication,
      retryEnded,
      diagnosticsRunId,
    });
    await seedRun(
      state,
      statePath,
      task,
      startingCommit,
      writerIdentity,
      options,
    );
    if (activityRequest?.reviewFollows)
      automaticReviews.set(state, activityRequest.reviewFollows);

    return await driveRun({
      state,
      statePath,
      stateDirectory,
      task,
      options,
      phaseRunner,
      discussionReader,
      publication,
      signal,
      hookGate,
      resumePublication,
      resumeChecks,
      reviewPullRequest,
      initializeRunRepository,
      activity,
      observe,
      observationIdentity,
      phaseObservation,
    });
  } catch (error) {
    refused = (error as { stopCode?: unknown } | null)?.stopCode === "refusal";
    throw error;
  } finally {
    await cleanUpRun({
      refused,
      phaseRunner,
      lock,
      state,
      statePath,
      activity,
      task,
      stateDirectory,
      options,
      observe,
      observationIdentity,
    });
  }
}
