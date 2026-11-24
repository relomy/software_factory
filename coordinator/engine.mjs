import { closeExecution, retainExecutionLease } from "./execution-cleanup.mjs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { admitActivity } from "./activity.mjs";
import { gitChildEnv } from "./git-env.mjs";
import { captureCoordinatorIdentity } from "./coordinator-identity.mjs";
import { archiveRetryCandidate } from "./retry-archive.mjs";
import {
  isInvalidResultEnd,
  makeInvalidResultEnding,
} from "./invalid-result-ending.ts";
import { persist, writePhaseEvidence } from "./run-persistence.mjs";
import {
  finish,
  linkDiagnostics,
  reportRecoveries,
  reportTargets,
  terminalObservations,
} from "./run-outcome.ts";
import { resumeOrStartRun } from "./saved-run-resume.ts";
import { acquireLease, releaseLease } from "./lease.mjs";
import { requireHead, validateTask } from "./task-validation.mjs";
import { setupFinding } from "./sandbox-setup.mjs";
import { resolveModelSelection } from "./model-selection.mjs";
import { publishDraftPullRequest } from "./publication.mjs";
import { correctionRequest } from "./check-attribution.mjs";
import {
  MAX_CORRECTION_CYCLES,
  makeCheckCorrection,
} from "./check-correction.ts";
import { publicationIntent } from "./recovery-classification.mjs";
import { makePhaseExecution } from "./phase-execution.ts";
import { makeFinalReview, makePublish } from "./review-publication.ts";

const SOURCE_GIT_PREVIEW_LINES = 10;

export function defaultStateDirectory() {
  return join(homedir(), ".local", "share", "software-factory", "coordinator");
}

export async function loadTask(taskPath, { headOptional = false } = {}) {
  const task = JSON.parse(await readFile(taskPath, "utf8"));
  validateTask(task, { headOptional });
  return task;
}

export function resolveMainTip({ repositoryPath }) {
  const ref = "main"; // No arbitrary baseline selector.
  try {
    return requireHead(
      execFileSync(
        "git",
        ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
        {
          cwd: repositoryPath,
          encoding: "utf8",
          env: gitChildEnv(),
          stdio: ["ignore", "pipe", "pipe"],
        }
      ).trim(),
      "main tip"
    );
  } catch (error) {
    // oxlint-disable-next-line eslint/preserve-caught-error -- Retain the existing Git failure summary without attaching raw subprocess output.
    throw new Error(
      `Cannot resolve ${ref} to a commit in ${repositoryPath}: ${error.stderr?.toString().trim() || error.message}`
    );
  }
}

export async function runTask(
  task,
  phaseRunner,
  stateDirectory = defaultStateDirectory(),
  options = {}
) {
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
  if (
    retryEnded &&
    (!startFromMain || resumeChecks || resumePublication || reviewPullRequest)
  )
    throw new Error(
      "Retrying an ended run requires a fresh direct implementation start"
    );
  if (
    resumePublication &&
    (!publication || resumeChecks || startFromMain || reviewPullRequest)
  )
    throw new Error(
      "Publication recovery requires implementation publication writers and its own resume mode"
    );
  if (startFromMain && resumeChecks) {
    throw new Error(
      "Direct implementation runs start a new run and cannot be combined with resume modes"
    );
  }
  if (reviewPullRequest && (startFromMain || resumeChecks)) {
    throw new Error(
      "A PR-head run cannot be combined with direct implementation or resume modes"
    );
  }
  if (reviewPullRequest && !publication)
    throw new Error("A PR-head run requires publication writers");
  if (reviewPullRequest && !reviewPullRequest.comparison)
    throw new Error(
      "A PR-head run requires a review comparison (the merge-base with the pull request's target branch)"
    );
  const coordinatorIdentity =
    options.coordinatorIdentity ?? (await captureCoordinatorIdentity());
  const executionConfig = {
    ...(options.executionConfig ?? {
      runner: "fixture",
      checkCommands: [],
    }),
  };
  if (
    !resumeChecks &&
    !resumePublication &&
    executionConfig.runner === "sandcastle"
  )
    executionConfig.modelSelection ??= resolveModelSelection({
      runner: "sandcastle",
      model: executionConfig.model,
    });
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
  const lock = await acquireLease(stateDirectory, task.id);
  const statePath = join(stateDirectory, `${task.id}.json`);
  let activity;
  let state;
  // Observers receive only closed lifecycle facts and never decide execution.
  const observe = (kind, facts) => {
    try {
      Promise.resolve(options.observer?.[kind]?.(facts)).catch(() => {});
    } catch {}
  };
  const observationIdentity = () => ({
    runId: (Array.isArray(state?.diagnosticsRunIds)
      ? state.diagnosticsRunIds
      : []
    ).find(
      (id) =>
        typeof id === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id
        )
    ),
    invocationId: diagnosticsRunId,
    invocationKind: resumeChecks || resumePublication ? "recovery" : "initial",
  });
  const phaseObservation = (phase, attempt) =>
    typeof options.observer?.detail === "function"
      ? (facts) =>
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
          `Task head ${task.input.head} is not the current main tip ${startingCommit}; main moved since it was resolved`
        );
      }
      task = { ...task, input: { ...task.input, head: startingCommit } };
    }
    state = await loadOrStartState(
      task,
      statePath,
      resumeChecks,
      coordinatorIdentity,
      executionConfig,
      intervention,
      reopenRunRepository,
      activityRequest?.source,
      resumePublication,
      retryEnded,
      stateDirectory,
      diagnosticsRunId
    );
    if (
      !retryEnded &&
      typeof diagnosticsRunId === "string" &&
      diagnosticsRunId.length > 0
    ) {
      linkDiagnostics(state, diagnosticsRunId);
      await persist(statePath, state);
    }
    if (options.report) reportTargets.set(state, options.report);
    if (resumePublication) reportRecoveries.add(state);
    if (writerIdentity) {
      // Visible, never silent: which identity the production writers used (explicit credential or gh fallback).
      // `none` (--no-writers) is recorded explicitly rather than left absent.
      state.writerIdentity = {
        mode: writerIdentity.mode,
        login: writerIdentity.login ?? null,
      };
      await persist(statePath, state);
    }
    if (startingCommit) {
      state.startingCommit = startingCommit;
      state.request = {
        title: task.title ?? null,
        request: task.request ?? null,
        comments: task.input.comments ?? [],
      };
      state.events.push({
        type: "implementation-started",
        startingCommit,
        ref: "main",
        at: new Date().toISOString(),
      });
      await persist(statePath, state);
    }

    if (reviewPullRequest) {
      // The run starts from the pull request's current head, which is recorded as its starting commit (and
      // stays the identity every publication guard checks). What the reviewer compares against is separate:
      // the merge-base with the target branch, recorded here with the target tip it was derived from.
      state.startingCommit = reviewPullRequest.head;
      state.pullRequestReview = {
        number: reviewPullRequest.number,
        branch: reviewPullRequest.branch,
        factoryOwned: reviewPullRequest.factoryOwned !== false,
        ...reviewPullRequest.comparison,
      };
      state.publication = {
        branch: reviewPullRequest.branch,
        commit: reviewPullRequest.head,
        startingCommit: reviewPullRequest.head,
        pullRequest: {
          number: reviewPullRequest.number,
          url: reviewPullRequest.url,
          draft: reviewPullRequest.draft,
          title: reviewPullRequest.title,
          body: reviewPullRequest.body,
        },
      };
      state.events.push({
        type: "pull-request-review-started",
        number: reviewPullRequest.number,
        startingCommit: reviewPullRequest.head,
        ...reviewPullRequest.comparison,
        at: new Date().toISOString(),
      });
      await persist(statePath, state);
    }

    // Acceptance (record the attempt and its source, then add the label, best effort) happens once the agent can start
    // real work: from the runner's readiness signal, or just before a runner that has no pre-work of its own. A run
    // that fails earlier (repository initialization, workspace setup, preflight, probe) is never accepted.
    let acceptance;
    const acceptOnce = () => (acceptance ??= activity?.accept(state));

    const { phase, recordSourceGitNotes, recordRunRepository } =
      makePhaseExecution({
        state,
        statePath,
        stateDirectory,
        task,
        options,
        phaseRunner,
        discussionReader,
        publication,
        signal,
        acceptOnce,
        observe,
        observationIdentity,
        phaseObservation,
      });

    const {
      attributedChecks,
      correct,
      correctIfNeeded,
      rangeRejected,
      finalChecks,
    } = makeCheckCorrection({
      phaseRunner,
      task,
      state,
      statePath,
      signal,
      hookGate,
      publication,
      phase,
      phaseObservation,
      recordSourceGitNotes,
    });

    const { finalReview } = makeFinalReview({
      state,
      statePath,
      phase,
      finalChecks,
      publication,
      task,
    });

    const { endOnInvalidResult } = makeInvalidResultEnding({
      state,
      statePath,
      signal,
      attributedChecks,
      publication,
      task,
    });

    const { publish } = makePublish({
      state,
      statePath,
      signal,
      publication,
      resumePublication,
      task,
    });

    try {
      if (initializeRunRepository && !state.runRepository) {
        state.currentPhase = "repository-initialization";
        await persist(statePath, state);
        await initializeRunRepository({
          startingCommit: state.startingCommit,
          taskId: task.id,
          record: recordRunRepository,
        });
      }
      if (resumePublication) {
        const recovery = state.events.findLast(
          (event) => event?.type === "resume"
        );
        await acceptOnce();
        const checks = await phase("checks", { head: state.currentHead });
        if (checks.result !== "passed" || (await rangeRejected()))
          return await finish(statePath, state, "checks-failed", {
            failedStage: "publication-recovery-checks",
            findings:
              checks.result === "passed"
                ? correctionRequest({ checks, hookBypass: state.hookBypass })
                    .findings
                : (checks.findings ?? []),
          });
        if (recovery.reportOnly) {
          state.currentPhase = "publication";
          const intent = publicationIntent(state);
          if (
            intent.branch !== state.publication.branch ||
            intent.base !== (publication.base ?? "main")
          )
            throw new Error(
              "The publication branch or base differs from the saved destination; inspect the saved run"
            );
          await publishDraftPullRequest({
            publication,
            task,
            state,
            recovery: true,
            reportOnly: true,
          });
        } else {
          await publish();
        }
        return await finish(statePath, state, "human-review", {
          publicationRecovered: !recovery.reportOnly,
          ...(recovery.reportOnly ? { findings: [] } : {}),
        });
      }
      if (!resumeChecks && !reviewPullRequest) {
        const implementation = await phase("implementation");
        const { summary, choices, blocker, diffSummary } = implementation;
        state.implementationReport = {
          summary,
          choices,
          blocker,
          ...(diffSummary ? { diffSummary } : {}),
          edited: implementation.head !== undefined || Boolean(diffSummary),
        };
        if (implementation.result === "implemented") {
          state.prTitle = implementation.prTitle;
          state.prBody = implementation.prBody;
        }
        if (implementation.result === "question") {
          if (implementation.head) state.currentHead = implementation.head;
          return await finish(statePath, state, "needs-human", {
            reasonKind: "question",
            questions: implementation.questions,
          });
        }
        state.currentHead = requireHead(
          implementation.head,
          "implementation head"
        );
        await persist(statePath, state);
      }

      while (true) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
        const checks = await attributedChecks(state.currentHead);
        if (checks.result === "question") {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
          return await finish(statePath, state, "needs-human", {
            reasonKind: "question",
            questions: checks.questions,
          });
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
        const step = await correctIfNeeded(checks);
        if (step?.ended) return step.ended;
        if (step) continue;

        if (publication && state.publication?.commit !== state.currentHead) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
          await publish();
        }

        // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
        if (publication) return await finalReview();

        // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
        const review = await phase("review", { head: state.currentHead });
        if (review.reviewedHead !== state.currentHead)
          throw new Error("Review identity does not match the current head");
        if (review.result === "reviewed") {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
          return await finalReview({
            review,
            publishedHead: state.currentHead,
            publish: false,
          });
        }
        state.reviewedHeads.push({ head: review.reviewedHead });
        // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
        await persist(statePath, state);

        if (review.result === "question") {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
          return await finish(statePath, state, "needs-human", {
            reasonKind: "question",
            questions: review.questions,
            findings: review.findings ?? [],
          });
        }
        if (review.result === "approved") {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
          return await finish(statePath, state, "human-review", {
            findings: [],
          });
        }
        if (review.result !== "blocking") {
          throw new Error(`Unsupported review result: ${review.result}`);
        }
        if (state.correctionCycles >= MAX_CORRECTION_CYCLES) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
          return await finish(statePath, state, "human-review", {
            findings: review.findings ?? [],
          });
        }

        // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
        const ended = await correct(review.findings ?? []);
        if (ended) return ended;
      }
    } catch (caught) {
      let error = caught;
      if (isInvalidResultEnd(error)) {
        try {
          return await endOnInvalidResult(error);
        } catch (endError) {
          // The end itself could not be recorded (state write, abort): that is a failure of the run, as for any phase.
          error = endError;
        }
      }
      // The repo's setup failed in the model sandbox before the model started. It runs on the starting commit, so
      // this is main being red, not a technical failure and not the model's doing: end like a failing check.
      if (error?.setupFailure) {
        return await finish(statePath, state, "checks-failed", {
          failedStage: "setup",
          ...(resumePublication ? { publicationNeedsAttention: true } : {}),
          setupFailure: {
            ...error.setupFailure,
            commit: state.startingCommit ?? task.input.head,
          },
          findings: [setupFinding(error.setupFailure, { withOutput: false })],
        });
      }
      state.error = error instanceof Error ? error.message : String(error);
      // A sandboxed phase that changed the source repository's git data (nothing is restored): the full diff is
      // run evidence, and the state and report keep a short preview with a pointer to it.
      if (Array.isArray(error?.sourceGitChanges)) {
        const failed = state.history.at(-1);
        const evidence = await writePhaseEvidence(
          stateDirectory,
          task.id,
          "source-git-diff",
          failed?.attempt ?? 1,
          { changes: error.sourceGitChanges }
        );
        failed?.evidence?.push(evidence);
        state.sourceGitChanges = error.sourceGitChanges.slice(
          0,
          SOURCE_GIT_PREVIEW_LINES
        );
        state.sourceGitDiff = {
          path: evidence.path,
          lines: error.sourceGitChanges.length,
        };
      }
      // finish() moves currentPhase to "finished"; keep the phase that failed.
      state.failedPhase = state.currentPhase;
      if (state.currentPhase === "publication" || resumePublication)
        state.publicationNeedsAttention = true;
      await finish(statePath, state, "failed");
      throw error;
    }
  } finally {
    try {
      await closeExecution(phaseRunner);
    } catch (error) {
      retainExecutionLease(lock, error);
      if (state) {
        state.cleanupError = lock.cleanupError;
        await persist(statePath, state);
      }
      // oxlint-disable-next-line eslint/no-unsafe-finally -- Unconfirmed cleanup must override the run result and retain exclusion.
      throw error;
    } finally {
      try {
        // Still under the lease: end the label from the saved terminal outcome (contained; never throws).
        if (!state?.cleanupError || !publicationIntent(state))
          await activity?.finalize();
      } finally {
        try {
          await releaseLease(lock, task.id);
        } finally {
          if (state && terminalObservations.has(state))
            observe("run", {
              ...observationIdentity(),
              ...terminalObservations.get(state),
            });
          // One overall shutdown deadline, including arbitrary observer failures.
          let timer;
          try {
            await Promise.race([
              Promise.resolve().then(() => options.observer?.flush?.()),
              new Promise((fulfill) => {
                timer = setTimeout(fulfill, 1950);
                // Keep this bounded wait alive until the caller can finalize
                // its result and exit code, even after the run deadline fired.
              }),
            ]);
          } catch {
          } finally {
            clearTimeout(timer);
          }
        }
      }
    }
  }
}

async function loadOrStartState(
  task,
  statePath,
  resumeChecks,
  coordinatorIdentity,
  executionConfig,
  intervention,
  reopenRunRepository,
  suppliedSource,
  resumePublication,
  retryEnded = false,
  stateDirectory,
  diagnosticsRunId
) {
  let retryMetadata;
  const hasSavedState = await exists(statePath);
  if (hasSavedState && retryEnded) {
    retryMetadata = await archiveRetryCandidate({
      statePath,
      stateDirectory,
      taskId: task.id,
      suppliedSource,
      diagnosticsRunId,
      task,
    });
  }
  return await resumeOrStartRun({
    task,
    statePath,
    resumeChecks,
    coordinatorIdentity,
    executionConfig,
    intervention,
    reopenRunRepository,
    suppliedSource,
    resumePublication,
    retryEnded,
    diagnosticsRunId,
    hasSavedState,
    retryMetadata,
  });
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
