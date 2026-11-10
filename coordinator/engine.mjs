import { chmod, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { reportRun } from "./report.mjs";
import { publishDraftPullRequest, completeReview } from "./publication.mjs";

export const MAX_CORRECTION_CYCLES = 2;
export const MAX_SETUP_RETRIES = 1;

export function defaultStateDirectory() {
  return join(homedir(), ".local", "share", "software-factory", "coordinator");
}

export async function loadTask(taskPath, { headOptional = false } = {}) {
  const task = JSON.parse(await readFile(taskPath, "utf8"));
  validateTask(task, { headOptional });
  return task;
}

export function implementationTaskFromReadiness(parentTask, { retryOf } = {}) {
  const attempt = retryOf ? 2 : 1;
  const id = retryOf ? `${parentTask.id}-implementation-retry1` : `${parentTask.id}-implementation`;
  if (id.length > 64) throw new Error("Readiness parent task id is too long for an implementation continuation");
  return {
    ...parentTask,
    id,
    input: {
      ...parentTask.input,
      implementationLineage: { parentTaskId: parentTask.id, ...(retryOf ? { attempt, retryOf } : {}) },
    },
  };
}

export function resolveMainTip({ repositoryPath, ref = "main" }) {
  try {
    return requireHead(execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
      cwd: repositoryPath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim(), "main tip");
  } catch (error) {
    throw new Error(`Cannot resolve ${ref} to a commit in ${repositoryPath}: ${error.stderr?.toString().trim() || error.message}`);
  }
}

export async function runTask(task, phaseRunner, stateDirectory = defaultStateDirectory(), options = {}) {
  const { signal, startFromMain, resumeChecks = false, retrySetup = false, readinessOnly = false, implementationParentTask, implementationRetryFromTaskId, intervention, publication, discussionReader, writerIdentity } = options;
  if (startFromMain && (resumeChecks || retrySetup || readinessOnly || implementationParentTask)) {
    throw new Error("Direct implementation runs start a new run and cannot be combined with readiness, resume, or continuation modes");
  }
  if (retrySetup && !readinessOnly) throw new Error("--retry-setup requires readiness-only mode");
  if (implementationParentTask && (resumeChecks || retrySetup || readinessOnly)) {
    throw new Error("Readiness implementation continuation cannot be combined with another resume mode");
  }
  if (implementationRetryFromTaskId && (!implementationParentTask || !intervention)) {
    throw new Error("Implementation setup recovery requires a readiness parent and an explicit intervention note");
  }
  const coordinatorIdentity = options.coordinatorIdentity ?? await captureCoordinatorIdentity();
  const executionConfig = options.executionConfig ?? { runner: "fixture", checkCommands: [] };
  validateTask(task, { headOptional: Boolean(startFromMain) });
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const lock = await acquireLease(stateDirectory, task.id);
  const statePath = join(stateDirectory, `${task.id}.json`);

  try {
    let startingCommit;
    if (startFromMain) {
      // A new implementation run starts from the main tip resolved now, never from prior worktrees or edits.
      startingCommit = resolveMainTip(startFromMain);
      task = { ...task, input: { ...task.input, head: startingCommit } };
    }
    const state = await loadOrStartState(task, statePath, resumeChecks, retrySetup, coordinatorIdentity, executionConfig, intervention, implementationParentTask, implementationRetryFromTaskId, stateDirectory);
    if (options.report) reportTargets.set(state, options.report);
    if (writerIdentity) {
      // Visible, never silent: which identity the production writers used (explicit credential or gh fallback).
      state.writerIdentity = { mode: writerIdentity.mode, login: writerIdentity.login ?? null };
      await persist(statePath, state);
    }
    if (startingCommit) {
      state.startingCommit = startingCommit;
      state.request = { title: task.title ?? null, request: task.request ?? null, answers: task.input.answers ?? [] };
      state.events.push({ type: "implementation-started", startingCommit, ref: startFromMain.ref ?? "main", at: new Date().toISOString() });
      await persist(statePath, state);
    }

    const phase = async (name, context = {}) => {
      state.currentPhase = name;
      const historyEntry = {
        phase: name,
        status: "started",
        attempt: state.history.filter((entry) => entry.phase === name).length + 1,
        at: new Date().toISOString(),
      };
      state.history.push(historyEntry);
      await persist(statePath, state);

      try {
        let discussion;
        if (name === "review" && discussionReader) {
          // Fresh human discussion (issue + PR) for the reviewer; a read failure is recorded, not fatal.
          try {
            discussion = await discussionReader({ pullRequest: state.publication?.pullRequest });
          } catch (error) {
            discussion = [];
            state.events ??= [];
            state.events.push({ type: "discussion-read-failed", error: error instanceof Error ? error.message : String(error), at: new Date().toISOString() });
          }
        }
        const rawResult = await phaseRunner.run(name, {
          ...(discussion ? { discussion } : {}),
          task,
          inputIdentity: state.inputIdentity,
          currentHead: state.currentHead,
          startingCommit: state.startingCommit,
          coordinatorIdentity: state.coordinatorIdentity,
          correctionCycles: state.correctionCycles,
          phaseAttempt: historyEntry.attempt,
          checkAttempt: name === "checks" ? state.checkAttempts.length + 1 : undefined,
          captureEvidence: async (evidence) => {
            const evidenceRef = await writePhaseEvidence(stateDirectory, task.id, name, historyEntry.attempt, evidence);
            historyEntry.evidence ??= [];
            historyEntry.evidence.push(evidenceRef);
            await persist(statePath, state);
            return evidenceRef;
          },
          signal,
          ...context,
        });
        const result = normalizeResult(name, rawResult);

        historyEntry.status = "completed";
        historyEntry.result = result;
        historyEntry.completedAt = new Date().toISOString();
        if (name === "checks") {
          state.checkAttempts.push({
            attempt: state.checkAttempts.length + 1,
            head: context.head ?? state.currentHead,
            result: result.result,
            findings: result.findings ?? [],
            diagnostics: result.diagnostics ?? [],
            at: historyEntry.completedAt,
          });
        }
        if (result.result === "question") {
          state.events.push({
            type: "human-question",
            phase: name,
            questions: result.questions,
            at: new Date().toISOString(),
          });
        }
        await persist(statePath, state);
        return result;
      } catch (error) {
        const evidenceRef = await writePhaseEvidence(stateDirectory, task.id, name, historyEntry.attempt, { error });
        historyEntry.evidence ??= [];
        historyEntry.evidence.push(evidenceRef);
        historyEntry.status = "failed";
        historyEntry.error = error instanceof Error ? error.message : String(error);
        if (error?.preModelSetupFailure === true) {
          historyEntry.failureBoundary = { stage: "runner-setup", modelInvoked: false, retryable: true };
        }
        historyEntry.completedAt = new Date().toISOString();
        if (name === "checks") {
          state.checkAttempts.push({
            attempt: state.checkAttempts.length + 1,
            head: context.head ?? state.currentHead,
            result: "error",
            error: historyEntry.error,
            diagnostics: Array.isArray(error?.diagnostics) ? error.diagnostics : [],
            ...(error?.checkDiagnostic ? { diagnostic: error.checkDiagnostic } : {}),
            at: historyEntry.completedAt,
          });
        }
        await persist(statePath, state);
        throw error;
      }
    };

    // Final review: a fresh reviewer may edit and commit (never push). The coordinator re-checks the exact
    // reviewer-modified commit, allows corrections within the existing budget and deadline, then performs
    // the guarded update, review comment, and ready transition.
    const finalReview = async () => {
      const publishedHead = state.currentHead;
      const review = await phase("review", { head: publishedHead });
      if (review.reviewedHead !== undefined && review.reviewedHead !== publishedHead) {
        throw new Error("Review identity does not match the published head");
      }
      if (review.specRevision !== undefined && review.specRevision !== state.inputIdentity.specRevision) {
        throw new Error("Review identity does not match the input specification");
      }
      state.reviewedHeads.push({
        head: publishedHead,
        resultHead: review.head ?? publishedHead,
        specRevision: state.inputIdentity.specRevision,
        specContentDigest: state.inputIdentity.specContentDigest,
        taskContentDigest: state.inputIdentity.taskContentDigest,
      });
      if (!["reviewed", "question"].includes(review.result)) {
        throw new Error(`Unsupported final review result: ${review.result}`);
      }
      if (review.result === "question") {
        if (review.head) state.currentHead = review.head;
        await persist(statePath, state);
        return await finish(statePath, state, "needs-human", { questions: review.questions });
      }
      state.reviewSummary = review.summary ?? null;
      state.currentHead = review.head ?? publishedHead;
      await persist(statePath, state);

      // Checks cover one exact commit: an unchanged head is already covered by the passing pre-review run.
      if (state.currentHead !== publishedHead) {
        while (true) {
          const checks = await phase("checks", { head: state.currentHead });
          if (checks.result === "question") {
            return await finish(statePath, state, "needs-human", { questions: checks.questions });
          }
          if (checks.result === "passed") break;
          if (state.correctionCycles >= MAX_CORRECTION_CYCLES || signal?.aborted) {
            return await finish(statePath, state, "checks-failed", { findings: checks.findings ?? [] });
          }
          const correction = await phase("correction", { head: state.currentHead, findings: checks.findings ?? [] });
          if (correction.result === "question") {
            return await finish(statePath, state, "needs-human", { questions: correction.questions, findings: checks.findings ?? [] });
          }
          const correctedHead = requireHead(correction.head, "correction head");
          if (correctedHead === state.currentHead) throw new Error("Correction must produce a new head");
          state.currentHead = correctedHead;
          state.correctionCycles += 1;
          await persist(statePath, state);
        }
      }

      state.publication = await completeReview({ publication, task, state });
      state.review = state.publication.review;
      state.events.push({ type: "review-completed", commit: state.currentHead, at: new Date().toISOString() });
      await persist(statePath, state);
      return await finish(statePath, state, "human-review", { findings: [] });
    };

    try {
      if (!resumeChecks && !implementationParentTask && !startFromMain) {
        const readiness = await phase("readiness");
        if (readiness.result === "question") {
          return await finish(statePath, state, "needs-human", { questions: readiness.questions });
        }
        if (readiness.result !== "ready") {
          return await finish(statePath, state, "triage", { reason: readiness.reason });
        }
        if (readinessOnly) {
          return await finish(statePath, state, "readiness-complete", { readinessVerdict: "ready" });
        }
      }

      if (!resumeChecks) {
        const implementation = await phase("implementation");
        const { summary, choices, blocker } = implementation;
        state.implementationReport = { summary, choices, blocker, edited: implementation.head !== undefined };
        if (implementation.result === "question") {
          if (implementation.head) state.currentHead = implementation.head;
          return await finish(statePath, state, "needs-human", { questions: implementation.questions });
        }
        state.currentHead = requireHead(implementation.head, "implementation head");
        await persist(statePath, state);
      }

      while (true) {
        const checks = await phase("checks", { head: state.currentHead });
        if (checks.result === "question") {
          return await finish(statePath, state, "needs-human", { questions: checks.questions });
        }
        if (checks.result !== "passed") {
          if (resumeChecks && state.correctionCycles < MAX_CORRECTION_CYCLES) {
            const correction = await phase("correction", {
              head: state.currentHead,
              findings: checks.findings ?? [],
            });
            if (correction.result === "question") {
              return await finish(statePath, state, "needs-human", {
                questions: correction.questions,
                findings: checks.findings ?? [],
              });
            }
            const correctedHead = requireHead(correction.head, "correction head");
            if (correctedHead === state.currentHead) throw new Error("Correction must produce a new head");
            state.currentHead = correctedHead;
            state.correctionCycles += 1;
            await persist(statePath, state);
            continue;
          }
          return await finish(statePath, state, "checks-failed", { findings: checks.findings ?? [] });
        }

        if (publication && state.publication?.commit !== state.currentHead) {
          state.publication = await publishDraftPullRequest({ publication, task, state });
          state.events.push({ type: "draft-pull-request-published", ...state.publication, at: new Date().toISOString() });
          await persist(statePath, state);
        }

        if (publication) return await finalReview();

        const review = await phase("review", { head: state.currentHead });
        if (review.reviewedHead !== state.currentHead || review.specRevision !== state.inputIdentity.specRevision) {
          throw new Error("Review identity does not match the current head and input specification");
        }
        state.reviewedHeads.push({
          head: review.reviewedHead,
          specRevision: review.specRevision,
          specContentDigest: state.inputIdentity.specContentDigest,
          taskContentDigest: state.inputIdentity.taskContentDigest,
        });
        await persist(statePath, state);

        if (review.result === "question") {
          return await finish(statePath, state, "needs-human", { questions: review.questions, findings: review.findings ?? [] });
        }
        if (review.result === "reviewed" && review.head !== state.currentHead) {
          throw new Error("Reviewer changed the head; reviewer commits require publication wiring for final checks");
        }
        if (review.result === "approved" || review.result === "reviewed") {
          return await finish(statePath, state, "human-review", { findings: [] });
        }
        if (review.result !== "blocking") {
          throw new Error(`Unsupported review result: ${review.result}`);
        }
        if (state.correctionCycles >= MAX_CORRECTION_CYCLES) {
          return await finish(statePath, state, "human-review", { findings: review.findings ?? [] });
        }

        const correction = await phase("correction", {
          head: state.currentHead,
          findings: review.findings ?? [],
        });
        if (correction.result === "question") {
          return await finish(statePath, state, "needs-human", {
            questions: correction.questions,
            findings: review.findings ?? [],
          });
        }
        const correctedHead = requireHead(correction.head, "correction head");
        if (correctedHead === state.currentHead) {
          throw new Error("Correction must produce a new head");
        }
        state.currentHead = correctedHead;
        state.correctionCycles += 1;
        await persist(statePath, state);
      }
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
      await finish(statePath, state, "failed");
      throw error;
    }
  } finally {
    try {
      await phaseRunner.close?.();
    } finally {
      await releaseLease(lock, task.id);
    }
  }
}

async function loadOrStartState(task, statePath, resumeChecks, retrySetup, coordinatorIdentity, executionConfig, intervention, implementationParentTask, implementationRetryFromTaskId, stateDirectory) {
  if (await exists(statePath)) {
    if (!resumeChecks && !retrySetup) throw new Error(`Task ${task.id} already has a state record; use an explicit supported resume operation`);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    const identityMatches = sameIdentity(state.inputIdentity, taskContentIdentity(task));
    const lastHistory = state.history?.at(-1);
    if (retrySetup) {
      const historicalSetupFailure = lastHistory?.failureBoundary?.stage === "runner-setup"
        && lastHistory.failureBoundary.modelInvoked === false
        && lastHistory.failureBoundary.retryable === true;
      const legacySetupFailure = lastHistory?.phase === "readiness"
        && lastHistory.status === "failed"
        && lastHistory.evidence?.length > 0
        && /fatal: a branch named .* already exists|branch .* is already checked out/u.test(lastHistory.error ?? "");
      const priorSetupRetries = (state.events ?? []).filter((event) => event.type === "retry" && event.operation === "readiness-setup").length;
      if (
        state.taskId !== task.id
        || !identityMatches
        || !sameRetryExecutionConfig(state.executionConfig, executionConfig)
        || state.status !== "failed"
        || lastHistory?.phase !== "readiness"
        || lastHistory.status !== "failed"
        || (!historicalSetupFailure && !legacySetupFailure)
        || priorSetupRetries >= MAX_SETUP_RETRIES
        || state.history.some((entry) => entry.phase === "readiness" && entry.status === "completed")
      ) {
        throw new Error("--retry-setup requires the same task/config and a failed readiness attempt proven to have stopped before model invocation");
      }
      state.events ??= [];
      state.events.push({
        type: "retry",
        operation: "readiness-setup",
        priorCoordinatorIdentity: state.coordinatorIdentity,
        retryCoordinatorIdentity: coordinatorIdentity,
        retryExecutionConfig: executionConfig,
        intervention: typeof intervention === "string" && intervention.length > 0 ? intervention : null,
        at: new Date().toISOString(),
      });
      state.status = "running";
      state.currentPhase = "accepted";
      delete state.finishedAt;
      delete state.error;
      await persist(statePath, state);
      return state;
    }
    const lastFailedChecks = lastHistory?.phase === "checks"
      && lastHistory.status === "completed"
      && lastHistory.result?.result === "failed";
    if (
      state.taskId !== task.id
      || !identityMatches
      || !sameIdentity(state.coordinatorIdentity, coordinatorIdentity)
      || !sameIdentity(state.executionConfig, executionConfig)
      || state.status !== "checks-failed"
      || !lastFailedChecks
    ) {
      throw new Error("--resume-checks requires the matching task identity and a saved checks-failed state");
    }
    requireHead(state.currentHead, "saved current head");
    state.status = "running";
    state.currentPhase = "checks";
    state.checkAttempts ??= [];
    state.events ??= [];
    state.events.push({
      type: "resume",
      operation: "checks",
      intervention: typeof intervention === "string" && intervention.length > 0 ? intervention : null,
      at: new Date().toISOString(),
    });
    delete state.finishedAt;
    delete state.findings;
    delete state.error;
    await persist(statePath, state);
    return state;
  }
  if (implementationParentTask) {
    const parentTask = implementationParentTask;
    const parentStatePath = join(stateDirectory, `${parentTask.id}.json`);
    let parentState;
    try {
      parentState = JSON.parse(await readFile(parentStatePath, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") throw new Error(`Readiness parent state is missing for task ${parentTask.id}`);
      throw error;
    }
    const readinessEntries = parentState.history?.filter((entry) => entry.phase === "readiness") ?? [];
    const lineage = task.input.implementationLineage;
    const isRetry = typeof implementationRetryFromTaskId === "string";
    const expectedParentChild = implementationTaskFromReadiness(parentTask);
    let failedAttempt;
    if (isRetry) {
      if (implementationRetryFromTaskId !== expectedParentChild.id || lineage.retryOf !== implementationRetryFromTaskId || lineage.attempt !== 2) {
        throw new Error("Implementation setup recovery must name the first deterministic implementation child");
      }
      try {
        failedAttempt = JSON.parse(await readFile(join(stateDirectory, `${implementationRetryFromTaskId}.json`), "utf8"));
      } catch (error) {
        if (error?.code === "ENOENT") throw new Error(`Failed implementation state is missing for task ${implementationRetryFromTaskId}`);
        throw error;
      }
      const branch = failedAttempt.executionConfig?.branch;
      const branchSeedFailure = typeof branch === "string"
        && failedAttempt.error?.includes(`git branch ${branch} refs/remotes/origin/${branch}`)
        && failedAttempt.error?.includes(`fatal: not a valid object name: 'refs/remotes/origin/${branch}'`);
      if (
        failedAttempt.status !== "failed"
        || failedAttempt.taskId !== implementationRetryFromTaskId
        || !sameIdentity(failedAttempt.inputIdentity, taskContentIdentity(expectedParentChild))
        || failedAttempt.implementationParent?.taskId !== parentTask.id
        || failedAttempt.history?.length !== 1
        || failedAttempt.history[0].phase !== "implementation"
        || failedAttempt.history[0].status !== "failed"
        || !branchSeedFailure
      ) {
        throw new Error("Implementation recovery requires the recorded pre-model task-branch seed failure");
      }
    } else if ((lineage.attempt ?? 1) !== 1 || lineage.retryOf) {
      throw new Error("Initial implementation continuation must use its first deterministic run identity");
    }
    if (
      parentState.taskId !== parentTask.id
      || !sameIdentity(parentState.inputIdentity, taskContentIdentity(parentTask))
      || parentState.status !== "readiness-complete"
      || parentState.readinessVerdict !== "ready"
      || readinessEntries.length !== 1
      || readinessEntries[0].status !== "completed"
      || readinessEntries[0].result?.result !== "ready"
      || parentState.history.length !== 1
      || lineage.parentTaskId !== parentTask.id
      || task.title !== parentTask.title
      || task.request !== parentTask.request
      || !sameIdentity(withoutImplementationLineage(task.input), parentTask.input)
      || taskContentIdentity(task).specContentDigest !== parentState.inputIdentity.specContentDigest
    ) {
      throw new Error("Implementation continuation requires the matching completed ready-only parent and unchanged pinned task content");
    }
    const state = {
      taskId: task.id,
      status: "running",
      currentPhase: "accepted",
      inputIdentity: taskContentIdentity(task),
      coordinatorIdentity,
      executionConfig,
      currentHead: task.input.head,
      correctionCycles: 0,
      reviewedHeads: [],
      checkAttempts: [],
      ...(task.input.answerLineage ? { answerLineage: task.input.answerLineage } : {}),
      implementationParent: {
        taskId: parentTask.id,
        inputIdentity: parentState.inputIdentity,
        readinessAttempt: readinessEntries[0].attempt,
        readinessFinishedAt: parentState.finishedAt,
        ...(isRetry ? { recoveredFromTaskId: implementationRetryFromTaskId } : {}),
      },
      events: [
        { type: "task-started", at: new Date().toISOString() },
        { type: "implementation-continuation", parentTaskId: parentTask.id, readinessAttempt: readinessEntries[0].attempt, at: new Date().toISOString() },
        ...(isRetry ? [{
          type: "implementation-setup-recovery",
          recoveredFromTaskId: implementationRetryFromTaskId,
          priorErrorDigest: sha256(failedAttempt.error),
          intervention,
          at: new Date().toISOString(),
        }] : []),
        ...(typeof intervention === "string" && intervention.length > 0
          ? [{ type: "operator-intervention", note: intervention, at: new Date().toISOString() }]
          : []),
      ],
      history: [],
      startedAt: new Date().toISOString(),
    };
    await persist(statePath, state);
    return state;
  }
  if (retrySetup) throw new Error(`No failed readiness setup state exists for task ${task.id}`);
  if (resumeChecks) throw new Error(`No saved checks-failed state exists for task ${task.id}`);

  const state = {
    taskId: task.id,
    status: "running",
    currentPhase: "accepted",
    inputIdentity: taskContentIdentity(task),
    coordinatorIdentity,
    executionConfig,
    currentHead: task.input.head,
    correctionCycles: 0,
    reviewedHeads: [],
    checkAttempts: [],
    ...(task.input.answerLineage ? { answerLineage: task.input.answerLineage } : {}),
    events: [
      { type: "task-started", at: new Date().toISOString() },
      ...(typeof intervention === "string" && intervention.length > 0
        ? [{ type: "operator-intervention", note: intervention, at: new Date().toISOString() }]
        : []),
    ],
    history: [],
    startedAt: new Date().toISOString(),
  };
  await persist(statePath, state);
  return state;
}

function withoutImplementationLineage(input) {
  const { implementationLineage: _implementationLineage, ...originalInput } = input;
  return originalInput;
}

function sameRetryExecutionConfig(prior, current) {
  if (sameIdentity(prior, current)) return true;
  if (!prior || !current) return false;
  const allowedLegacyKeys = new Set(["runner", "model", "repositoryPath", "branch", "checkCommands", "readinessOnly"]);
  const priorKeys = Object.keys(prior);
  if (priorKeys.length !== allowedLegacyKeys.size || priorKeys.some((key) => !allowedLegacyKeys.has(key))) return false;
  return priorKeys.every((key) => sameIdentity(prior[key], current[key]));
}

export async function captureCoordinatorIdentity() {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const git = (args, options = {}) => execFileSync("git", args, { cwd: repositoryRoot, ...options });
  const commit = git(["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const status = git(["status", "--porcelain=v1", "--untracked-files=all", "-z"]).toString("utf8");
  if (status.length === 0) return { commit, dirty: false, dirtyDigest: null };
  const statusLines = status.split("\0").filter(Boolean);
  const trackedChanges = statusLines.filter((line) => !line.startsWith("??")).map((line) => line.slice(0, 2));
  const untrackedPaths = statusLines.filter((line) => line.startsWith("??")).map((line) => line.slice(3));

  const digest = createHash("sha256");
  digest.update(status);
  digest.update(git(["diff", "--binary", "HEAD", "--"]));
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"]).toString("utf8");
  for (const path of untracked.split("\0").filter(Boolean)) {
    await addPathToDigest(digest, repositoryRoot, path);
  }
  return { commit, dirty: true, dirtyDigest: digest.digest("hex"), trackedChanges, untrackedPaths };
}

async function addPathToDigest(digest, repositoryRoot, path) {
  const entryPath = join(repositoryRoot, path);
  const info = await lstat(entryPath);
  digest.update(`\0${path}\0${info.isSymbolicLink() ? "symlink" : info.isDirectory() ? "directory" : "file"}\0`);
  if (info.isSymbolicLink()) {
    digest.update(await readlink(entryPath));
    return;
  }
  if (info.isDirectory()) {
    for (const name of (await readdir(entryPath)).sort()) {
      if (name === ".git") continue;
      await addPathToDigest(digest, repositoryRoot, join(path, name));
    }
    return;
  }
  digest.update(await readFile(entryPath));
}

function taskContentIdentity(task) {
  return {
    head: task.input.head,
    specRevision: task.input.specRevision,
    taskContentDigest: sha256(canonicalJson(task)),
    specContentDigest: sha256(canonicalJson({ title: task.title ?? null, request: task.request ?? null })),
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function sameIdentity(left, right) {
  return canonicalJson(left) === canonicalJson(right);
}

async function finish(statePath, state, status, details = {}) {
  state.status = status;
  state.currentPhase = "finished";
  state.finishedAt = new Date().toISOString();
  Object.assign(state, details);
  await persist(statePath, state);
  const report = reportTargets.get(state);
  if (report && !state.report) {
    // One report per ended run; failures are recorded without changing the run outcome.
    state.report = await reportRun({ report, state });
    await persist(statePath, state);
  }
  return state;
}

const reportTargets = new WeakMap();

export async function acquireLease(stateDirectory, taskId) {
  const path = join(stateDirectory, "active-task.lock");
  const token = randomUUID();
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") {
      let owner = "unknown owner";
      try {
        const current = JSON.parse(await readFile(path, "utf8"));
        owner = `task ${current.taskId}, pid ${current.pid}`;
      } catch {
        owner = "an unreadable lease";
      }
      throw new Error(`Another task holds the single-active-task lease (${owner})`);
    }
    throw error;
  }
  await handle.writeFile(JSON.stringify({ taskId, pid: process.pid, token, acquiredAt: new Date().toISOString() }));
  await handle.close();
  return { path, token };
}

export async function releaseLease(lock, taskId) {
  try {
    const owner = JSON.parse(await readFile(lock.path, "utf8"));
    if (owner.taskId === taskId && owner.token === lock.token) {
      await rm(lock.path);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function persist(path, state) {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await rename(temporaryPath, path);
}

async function writePhaseEvidence(stateDirectory, taskId, phase, attempt, evidence) {
  const directory = join(stateDirectory, "evidence", taskId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const filename = `${phase}-attempt-${String(attempt).padStart(3, "0")}-${randomUUID()}.json`;
  const path = join(directory, filename);
  const artifact = serializeEvidence(evidence);
  await writeFile(path, `${JSON.stringify({ format: "software-factory-phase-evidence/v1", ...artifact }, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  return { path: `evidence/${taskId}/${filename}`, capturedAt: new Date().toISOString() };
}

function serializeEvidence(value) {
  const seen = new WeakMap();
  let nextReference = 1;
  let visited = 0;
  const encode = (item, depth = 0) => {
    if (item === undefined) return { $type: "undefined" };
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number") return Number.isFinite(item) ? item : { $type: "number", value: String(item) };
    if (typeof item === "bigint") return { $type: "bigint", value: String(item) };
    if (typeof item === "symbol") return { $type: "symbol", description: item.description ?? null };
    if (typeof item === "function") return { $type: "function", name: item.name || null };
    if (depth >= 32) return { $type: "depth-limit" };
    if (++visited > 100000) return { $type: "node-limit" };
    if (seen.has(item)) return { $type: "circular-reference", reference: seen.get(item) };
    const reference = nextReference++;
    seen.set(item, reference);
    if (item instanceof Error) {
      const fields = Object.create(null);
      for (const key of Reflect.ownKeys(item)) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        const field = typeof key === "string" ? key : `[symbol:${key.description ?? ""}]`;
        fields[field] = descriptor && "value" in descriptor
          ? encode(descriptor.value, depth + 1)
          : { $type: "accessor", enumerable: Boolean(descriptor?.enumerable) };
      }
      for (const key of ["name", "message", "stack", "cause"]) {
        if (!(key in fields) && key in item) fields[key] = encode(item[key], depth + 1);
      }
      return { $type: "Error", reference, fields };
    }
    if (item instanceof Date) return { $type: "Date", value: Number.isNaN(item.valueOf()) ? "invalid" : item.toISOString() };
    if (Array.isArray(item)) return item.map((child) => encode(child, depth + 1));
    const fields = Object.create(null);
    for (const key of Reflect.ownKeys(item)) {
      if (typeof key !== "string") continue;
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor?.enumerable) continue;
      fields[key] = descriptor && "value" in descriptor
        ? encode(descriptor.value, depth + 1)
        : { $type: "accessor", enumerable: true };
    }
    return fields;
  };
  return encode(value);
}

async function exists(path) {
  try {
    await readFile(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function validateTask(task, { headOptional = false } = {}) {
  if (!task || typeof task !== "object") throw new Error("Task must be a JSON object");
  if (typeof task.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(task.id)) {
    throw new Error("Task id must contain 1–64 lowercase letters, digits, or hyphens");
  }
  if (!task.input || typeof task.input !== "object") throw new Error("Task input identity is required");
  if (!headOptional) requireHead(task.input.head, "input head");
  requireHead(task.input.specRevision, "spec revision");
}

function requireHead(value, name) {
  if (typeof value !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) {
    throw new Error(`${name} must be a full 40- or 64-character lowercase Git object id`);
  }
  return value;
}

function normalizeResult(phase, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${phase} phase must return a structured object`);
  }
  if (phase === "readiness") {
    if (!["ready", "not-ready", "question"].includes(value.result)) {
      throw new Error(`Unsupported readiness result: ${value.result}`);
    }
    return {
      result: value.result,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
      ...(value.result === "question" ? { questions: requireStrings(value.questions, "readiness questions") } : {}),
    };
  }
  if (phase === "implementation" || phase === "correction") {
    const narrative = {
      ...(typeof value.summary === "string" && value.summary ? { summary: value.summary } : {}),
      ...(Array.isArray(value.choices) && value.choices.length ? { choices: requireStrings(value.choices, `${phase} choices`) } : {}),
      ...(typeof value.blocker === "string" && value.blocker ? { blocker: value.blocker } : {}),
    };
    if (value.result === "question") {
      return {
        result: "question",
        questions: requireStrings(value.questions, `${phase} questions`),
        // A question may follow edits; the head then records the edited commit.
        ...(value.head !== undefined ? { head: requireHead(value.head, `${phase} head`) } : {}),
        ...narrative,
      };
    }
    if (value.result !== "implemented") throw new Error(`Unsupported ${phase} result: ${value.result}`);
    return {
      result: "implemented",
      head: requireHead(value.head, `${phase} head`),
      ...narrative,
    };
  }
  if (phase === "checks") {
    if (!["passed", "failed", "question"].includes(value.result)) {
      throw new Error(`Unsupported checks result: ${value.result}`);
    }
    return {
      result: value.result,
      ...(value.findings ? { findings: requireStrings(value.findings, "check findings", { allowEmpty: true }) } : {}),
      ...(Array.isArray(value.diagnostics)
        ? { diagnostics: requireStrings(value.diagnostics, "check diagnostics", { allowEmpty: true }) }
        : {}),
      ...(value.result === "question" ? { questions: requireStrings(value.questions, "check questions") } : {}),
    };
  }
  if (phase === "review" && (value.result === "reviewed" || (value.result === "question" && value.reviewedHead === undefined))) {
    return {
      result: value.result,
      ...(value.head !== undefined ? { head: requireHead(value.head, "review head") } : {}),
      ...(value.reviewedHead !== undefined ? { reviewedHead: requireHead(value.reviewedHead, "reviewed head") } : {}),
      ...(value.specRevision !== undefined ? { specRevision: requireHead(value.specRevision, "review specification revision") } : {}),
      ...(typeof value.summary === "string" && value.summary ? { summary: value.summary } : {}),
      ...(value.result === "question" ? { questions: requireStrings(value.questions, "review questions") } : {}),
    };
  }
  if (phase === "review") {
    if (!["approved", "blocking", "question"].includes(value.result)) {
      throw new Error(`Unsupported review result: ${value.result}`);
    }
    const result = {
      reviewedHead: requireHead(value.reviewedHead, "reviewed head"),
      specRevision: requireHead(value.specRevision, "review specification revision"),
      result: value.result,
      ...(value.findings ? { findings: requireStrings(value.findings, "review findings", { allowEmpty: true }) } : {}),
      ...(value.result === "question" ? { questions: requireStrings(value.questions, "review questions") } : {}),
    };
    if (value.result === "blocking" && !result.findings?.length) {
      throw new Error("Blocking review must include at least one finding");
    }
    return result;
  }
  throw new Error(`Unknown task phase: ${phase}`);
}

function requireStrings(values, name, { allowEmpty = false } = {}) {
  if (!Array.isArray(values) || (!allowEmpty && values.length === 0) || values.some((value) => typeof value !== "string" || value.length === 0)) {
    throw new Error(`${name} must be ${allowEmpty ? "an array" : "a non-empty array"} of non-empty strings`);
  }
  return values;
}
