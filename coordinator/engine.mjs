import { closeExecution, retainExecutionLease } from "./execution-cleanup.mjs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { admitActivity, assertSourceAssociation } from "./activity.mjs";
import { TASK_ID } from "./execution-run.mjs";
import { gitChildEnv } from "./git-env.mjs";
import { InvalidResultError } from "./invalid-result-error.mjs";
import { reportRun } from "./report.mjs";
import { resultShapeError } from "./result-shape.mjs";
import { saveRecordAtomically } from "./save-record.mjs";
import { setupFinding } from "./task-sandboxes.mjs";
import {
  assertModelSelection,
  resolveModelSelection,
} from "./model-selection.mjs";
import {
  publicationBranch,
  publishDraftPullRequest,
  completeReview,
  notifyFinalChecksFailed,
  postUnparsedReview,
} from "./publication.mjs";
import {
  correctionRequest,
  runChecksAndAttribute,
} from "./check-attribution.mjs";

export const MAX_CORRECTION_CYCLES = 2;
const SOURCE_GIT_PREVIEW_LINES = 10;
// The phases whose result block, still invalid after the resume, ends the run without failing it (`invalid-result`).
const INVALID_RESULT_PHASES = new Set([
  "implementation",
  "correction",
  "review",
]);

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
      resumePublication
    );
    if (typeof diagnosticsRunId === "string" && diagnosticsRunId.length > 0) {
      state.diagnosticsRunIds ??= [];
      state.diagnosticsRunIds.push(diagnosticsRunId);
      state.events.push({
        type: "diagnostics-linked",
        runId: diagnosticsRunId,
        at: new Date().toISOString(),
      });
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

    // Informational source git notes (refs/remotes/ moved by a fetch): recorded, never a failure.
    const recordSourceGitNotes = async (lines) => {
      state.sourceGitInformational = [
        ...new Set([...(state.sourceGitInformational ?? []), ...lines]),
      ];
      await persist(statePath, state);
    };

    // How the model sandbox got the repository's git hooks (see sandbox-hooks.mjs): recorded so a commit that ran
    // without them is never silent.
    const recordSandboxHooks = async (outcome) => {
      state.sandboxHooks = outcome;
      await persist(statePath, state);
    };

    // Whether the source checkout ignores Sandcastle's own output (see sandcastle-ignore.mjs).
    const recordSandcastleIgnore = async (outcome) => {
      state.sandcastleIgnore = outcome;
      await persist(statePath, state);
    };

    // The independent run repository is the root of every phase. Its metadata is saved before any dependent
    // execution, and a failure keeps whatever storage exists: there is no fallback to the source checkout.
    const recordRunRepository = async (metadata) => {
      state.runRepository = { ...metadata };
      await persist(statePath, state);
    };
    const recordTaskWorkspace = async (path) => {
      state.runRepository.taskWorkspace = path;
      await persist(statePath, state);
    };

    const phase = async (name, context = {}) => {
      const modelSelection =
        state.executionConfig?.modelSelection ?? options.modelSelection ?? null;
      if (name !== "checks" && state.executionConfig?.runner === "sandcastle")
        assertModelSelection(modelSelection);
      state.currentPhase = name;
      const historyEntry = {
        phase: name,
        status: "started",
        attempt:
          state.history.filter((entry) => entry.phase === name).length + 1,
        at: new Date().toISOString(),
      };
      state.history.push(historyEntry);
      await persist(statePath, state);

      try {
        let discussion;
        if (name === "review" && discussionReader) {
          // Fresh human discussion (issue + PR) for the reviewer; a read failure is recorded, not fatal.
          try {
            discussion = await discussionReader({
              pullRequest: state.publication?.pullRequest,
            });
          } catch (error) {
            discussion = [];
            state.events ??= [];
            state.events.push({
              type: "discussion-read-failed",
              error: error instanceof Error ? error.message : String(error),
              at: new Date().toISOString(),
            });
          }
        }
        if (!phaseRunner.reportsReadiness) await acceptOnce();
        const rawResult = await phaseRunner.run(name, {
          readyForFirstTurn: acceptOnce,
          ...(discussion ? { discussion } : {}),
          task,
          ...(state.executionConfig?.runner === "sandcastle"
            ? { modelSelection }
            : {}),
          inputIdentity: state.inputIdentity,
          currentHead: state.currentHead,
          startingCommit: state.startingCommit,
          reviewBase: state.pullRequestReview?.mergeBase,
          pullRequest: state.publication?.pullRequest,
          coordinatorIdentity: state.coordinatorIdentity,
          correctionCycles: state.correctionCycles,
          phaseAttempt: historyEntry.attempt,
          checkAttempt:
            name === "checks" ? state.checkAttempts.length + 1 : undefined,
          captureEvidence: async (evidence) => {
            if (evidence.resolvedModel)
              (historyEntry.modelObservations ??= []).push(
                evidence.resolvedModel
              );
            const evidenceRef = await writePhaseEvidence(
              stateDirectory,
              task.id,
              name,
              historyEntry.attempt,
              evidence
            );
            historyEntry.evidence ??= [];
            historyEntry.evidence.push(evidenceRef);
            await persist(statePath, state);
            // The state keeps the path relative to the state directory; a message for the operator needs one that
            // opens from anywhere.
            return {
              ...evidenceRef,
              absolutePath: resolve(stateDirectory, evidenceRef.path),
            };
          },
          // The model was resumed once for a result it had not emitted: why, and each turn's evidence file.
          recordContinuation: async (continuation) => {
            historyEntry.continuation = continuation;
            await persist(statePath, state);
          },
          recordSourceGitNotes,
          recordSandboxHooks,
          recordSandcastleIgnore,
          ...(state.runRepository
            ? { runRepository: state.runRepository, recordTaskWorkspace }
            : {}),
          signal,
          ...context,
        });
        const result = normalizeResult(name, rawResult, {
          requirePullRequest: Boolean(publication),
        });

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
        observe("attempt", {
          ...observationIdentity(),
          phase: name,
          attempt: historyEntry.attempt,
          start: historyEntry.at,
          end: historyEntry.completedAt,
          outcome: result.result === "failed" ? "failed" : "completed",
          repair:
            historyEntry.continuation?.resumed === true
              ? "observed"
              : historyEntry.continuation
                ? "unknown"
                : "not-observed",
        });
        return result;
      } catch (error) {
        const evidenceRef = await writePhaseEvidence(
          stateDirectory,
          task.id,
          name,
          historyEntry.attempt,
          { error }
        );
        historyEntry.evidence ??= [];
        historyEntry.evidence.push(evidenceRef);
        const invalidResult = isInvalidResultEnd(error);
        historyEntry.status = invalidResult ? "invalid-result" : "failed";
        historyEntry.error =
          error instanceof Error ? error.message : String(error);
        if (invalidResult) {
          // The raw text is evidence only: the coordinator acts on nothing in it.
          // The commits the sandbox recorded for the phase, from git: kept beside `modelWork.head`.
          historyEntry.commits = error.commits;
          historyEntry.invalidResult = {
            kind: error.kind,
            error: error.resultError,
            blocks: error.blocks,
            turns: error.turns.map(
              ({ kind, error: caughtError, blocks, evidence }) => ({
                kind,
                error: caughtError,
                blocks,
                ...(evidence ? { evidence: evidence.path } : {}),
              })
            ),
          };
        }
        // The model finished before the phase failed (the source git guard fires after it): keep what it did.
        if (error?.modelWork) {
          historyEntry.modelWork = error.modelWork;
          if (name === "implementation") {
            const { head, summary, choices, blocker } = error.modelWork;
            state.implementationReport = {
              summary,
              choices,
              blocker,
              edited: head !== undefined,
            };
          }
        }
        historyEntry.completedAt = new Date().toISOString();
        if (name === "checks") {
          state.checkAttempts.push({
            attempt: state.checkAttempts.length + 1,
            head: context.head ?? state.currentHead,
            result: "error",
            error: historyEntry.error,
            diagnostics: Array.isArray(error?.diagnostics)
              ? error.diagnostics
              : [],
            ...(error?.checkDiagnostic
              ? { diagnostic: error.checkDiagnostic }
              : {}),
            at: historyEntry.completedAt,
          });
        }
        await persist(statePath, state);
        observe("attempt", {
          ...observationIdentity(),
          phase: name,
          attempt: historyEntry.attempt,
          start: historyEntry.at,
          end: historyEntry.completedAt,
          outcome: "failed",
          repair:
            historyEntry.continuation?.resumed === true
              ? "observed"
              : "unknown",
        });
        throw error;
      }
    };

    // Checks at one head, with each failure attributed (introduced / pre-existing / unknown) by re-running the
    // checks once on the starting commit (see check-attribution.mjs). The baseline run is the same checks
    // phase on another commit; it is not a run phase, so it adds no history or check attempt. Its result does
    // not depend on the head, so it is kept for the rest of the run.
    let baselineChecks;
    const baselineAt = (commit) => {
      baselineChecks ??= (async () => {
        try {
          const result = await phaseRunner.run("checks", {
            task,
            baseline: true,
            head: commit,
            currentHead: commit,
            startingCommit: state.startingCommit,
            checkAttempt: state.checkAttempts.length,
            signal,
            recordSourceGitNotes,
          });
          state.baselineChecks = {
            commit,
            result: result.result,
            findings: result.findings ?? [],
          };
          return result;
        } catch (error) {
          state.baselineChecks = {
            commit,
            error: error instanceof Error ? error.message : String(error),
          };
          throw error;
        } finally {
          await persist(statePath, state);
        }
      })();
      return baselineChecks;
    };
    const attributedChecks = async (head) => {
      const checks = await runChecksAndAttribute(
        { head, baseCommit: state.startingCommit ?? task.input.head },
        {
          runner: {
            head: (commit) => phase("checks", { head: commit }),
            baseline: baselineAt,
          },
        }
      );
      if (checks.failures.length > 0) {
        // `reason` and `evidence` are present only for `unknown`: why no baseline could vouch for the failure.
        state.checkAttempts.at(-1).attribution = checks.failures.map(
          ({ check, attribution, reason, evidence }) => ({
            check,
            attribution,
            ...(reason ? { reason, evidence } : {}),
          })
        );
        await persist(statePath, state);
      }
      return checks;
    };

    // One correction cycle on the current head. Returns the finished state when the run ends (a question);
    // otherwise the head and the shared cycle budget advance and it returns undefined.
    const correct = async (findings) => {
      const correction = await phase("correction", {
        head: state.currentHead,
        findings,
      });
      if (correction.result === "question") {
        return await finish(statePath, state, "needs-human", {
          reasonKind: "question",
          questions: correction.questions,
          findings,
        });
      }
      const correctedHead = requireHead(correction.head, "correction head");
      if (correctedHead === state.currentHead)
        throw new Error("Correction must produce a new head");
      state.currentHead = correctedHead;
      state.correctionCycles += 1;
      await persist(statePath, state);
    };

    // The correction decision for a head whose checks just ran: attributed check failures, then the hook gate
    // (run only when the checks leave nothing to correct). Returns undefined when nothing needs correcting
    // (the head may proceed), `{ ended }` when the run ends here, or `{}` after a correction (re-check).
    const correctIfNeeded = async (checks, { failedStage } = {}) => {
      let request = correctionRequest({ checks });
      let exhausted = [
        "checks-failed",
        {
          findings: checks?.findings ?? [],
          ...(failedStage ? { failedStage } : {}),
        },
      ];
      // Nothing introduced is left but the checks still fail: main is already red (or the baseline is
      // unknown), so nothing is corrected or published.
      if (!request && checks?.failures?.length > 0)
        return { ended: await finish(statePath, state, ...exhausted) };
      if (!request && (await rangeRejected())) {
        request = correctionRequest({ checks, hookBypass: state.hookBypass });
        exhausted = ["needs-human", { reasonKind: "correction-exhausted" }];
      }
      if (!request) return undefined;
      if (state.correctionCycles >= MAX_CORRECTION_CYCLES || signal?.aborted)
        return { ended: await finish(statePath, state, ...exhausted) };
      return { ended: await correct(request.findings) };
    };

    // Verify startingCommit..currentHead against the target repo's hooks. Run once on every head whose checks
    // passed, before it is pushed, reviewed or handed off. A hook the model's commits skipped is a failure like
    // a failed check: it enters correction, and the run ends needs-human only when correction (within the
    // shared budget) cannot fix it. A head already verified clean is not re-run.
    let verifiedHead;
    const rangeRejected = async () => {
      if (!hookGate || verifiedHead === state.currentHead) return false;
      state.hookBypass = await hookGate({
        base: state.startingCommit,
        head: state.currentHead,
        ...(state.runRepository
          ? { repositoryPath: state.runRepository.repositoryPath }
          : {}),
      });
      await persist(statePath, state);
      if (!state.hookBypass.detected) verifiedHead = state.currentHead;
      return state.hookBypass.detected;
    };

    // Checks on the head a reviewer left, with corrections within the shared budget, until the head passes.
    // Returns the finished state when the run ends here, otherwise undefined. `covered` skips the first check
    // run when a passing run already covers this exact head.
    const finalChecks = async ({ covered }) => {
      while (true) {
        let checks;
        if (!covered) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
          checks = await attributedChecks(state.currentHead);
          if (checks.result === "question") {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
            return await finish(statePath, state, "needs-human", {
              reasonKind: "question",
              questions: checks.questions,
            });
          }
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
        const step = await correctIfNeeded(checks, {
          failedStage: "final-checks",
        });
        if (!step) return undefined;
        if (step.ended) {
          // Best effort: a failed notice is recorded and never changes the outcome.
          // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
          const notice = await notifyFinalChecksFailed({
            publication,
            task,
            state,
            reportTarget: reportTargets.get(state),
          });
          if (notice.status === "failed") {
            state.events.push({
              type: "final-checks-notice-failed",
              error: notice.error,
              at: new Date().toISOString(),
            });
            // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
            await persist(statePath, state);
          }
          return step.ended;
        }
        covered = false;
      }
    };

    // Final review: a fresh reviewer may edit and commit (never push). The coordinator re-checks the exact
    // reviewer-modified commit, allows corrections within the existing budget and deadline, then performs
    // the guarded update, review comment, and ready transition.
    const finalReview = async ({
      review,
      publishedHead = state.currentHead,
      publish = Boolean(publication),
    } = {}) => {
      review ??= await phase("review", { head: publishedHead });
      if (
        review.reviewedHead !== undefined &&
        review.reviewedHead !== publishedHead
      ) {
        throw new Error("Review identity does not match the published head");
      }
      state.reviewedHeads.push({
        head: publishedHead,
        resultHead: review.head ?? publishedHead,
      });
      if (!["reviewed", "question"].includes(review.result)) {
        throw new Error(`Unsupported final review result: ${review.result}`);
      }
      if (review.result === "question") {
        if (review.head) state.currentHead = review.head;
        await persist(statePath, state);
        return await finish(statePath, state, "needs-human", {
          reasonKind: "question",
          questions: review.questions,
        });
      }
      state.reviewSummary = review.summary ?? null;
      const reviewerCommit = review.head && review.head !== publishedHead;
      if (reviewerCommit && publish) {
        if (review.prTextError || !review.prBody) {
          state.currentHead = review.head;
          await persist(statePath, state);
          return await finish(statePath, state, "needs-human", {
            reasonKind: "invalid-pr-text",
            reason: review.prTextError
              ? `Review commit changed the pull request but returned invalid PR body: ${review.prTextError}`
              : "Review commit changed the pull request but omitted prBody; provide an updated pull request body before publication",
          });
        }
      }
      if (review.prBody) {
        state.prEditRequired = review.prBody !== state.prBody;
        state.prBody = review.prBody;
      }
      state.currentHead = review.head ?? publishedHead;
      await persist(statePath, state);

      // Checks cover one exact commit: an unchanged head is already covered by the passing pre-review run.
      const ended = await finalChecks({
        covered: state.currentHead === publishedHead,
      });
      if (ended) return ended;

      if (!publish) {
        return await finish(statePath, state, "human-review", { findings: [] });
      }
      state.publication = await completeReview({ publication, task, state });
      state.review = state.publication.review;
      state.events.push({
        type: "review-completed",
        commit: state.currentHead,
        at: new Date().toISOString(),
      });
      await persist(statePath, state);
      return await finish(statePath, state, "human-review", { findings: [] });
    };

    // The model's result report was unusable after the resume, so a human decides how to continue. The git head, when it
    // moved, is the only thing kept from the phase: it is checked, never corrected, pushed or published. The end is
    // `invalid-result` whether or not the checks complete: a checks error is recorded on the phase's entry (and shown in
    // the report), because the model's unusable report, not the checks, is why a human decides.
    const endOnInvalidResult = async (error) => {
      if (error.phase === "review") return await endOnUnreadableReview(error);
      if (error.head) {
        state.currentHead = error.head;
        const entry = state.history.findLast(
          (item) => item.status === "invalid-result"
        );
        await persist(statePath, state);
        try {
          await attributedChecks(error.head);
        } catch (checksError) {
          // An abort ends the run as it does anywhere else; any other checks error is only recorded.
          if (signal?.aborted) throw checksError;
          entry.checksError =
            checksError instanceof Error
              ? checksError.message
              : String(checksError);
          await persist(statePath, state);
        }
      }
      return await finish(statePath, state, "needs-human", {
        reasonKind: "invalid-result",
        reason: invalidResultReason(error),
      });
    };

    // A review whose result report was unusable after the resume. The factory's own steps are done on the head the
    // checks passed on, so the end follows git alone: no reviewer commit, and the run still hands off for review
    // (`human-review`, the PR left as it was); a reviewer commit, and nobody can tell whether the reviewer meant "done"
    // or "question", so a human decides (`needs-human`, the commit kept local). Either way no final checks, push,
    // PR edit, ready transition or usual review comment happens: they all need the verdict. The raw blocks reach the
    // PR only as the fenced, marker-safe comment of postUnparsedReview.
    const endOnUnreadableReview = async (error) => {
      const reviewerCommit = Boolean(error.head);
      if (reviewerCommit) {
        state.currentHead = error.head;
        await persist(statePath, state);
      }
      const comment = await postUnparsedReview({
        publication,
        task,
        state,
        reportTarget: reportTargets.get(state),
        raw: joinBlocks(error.blocks),
        error: error.resultError,
      });
      const unreadableReview = { error: error.resultError, comment };
      if (reviewerCommit)
        return await finish(statePath, state, "needs-human", {
          reasonKind: "invalid-result",
          reason: invalidResultReason(error),
          unreadableReview,
        });
      return await finish(statePath, state, "human-review", {
        findings: [],
        unreadableReview,
      });
    };

    // Acceptance (record the attempt and its source, then add the label, best effort) happens once the agent can start
    // real work: from the runner's readiness signal, or just before a runner that has no pre-work of its own. A run
    // that fails earlier (repository initialization, workspace setup, preflight, probe) is never accepted.
    let acceptance;
    const acceptOnce = () => (acceptance ??= activity?.accept(state));

    const publish = async () => {
      signal?.throwIfAborted();
      state.currentPhase = "publication";
      const intent = {
        type: "publication-started",
        commit: state.currentHead,
        branch: state.publication?.branch ?? publicationBranch(task.id),
        base: publication.base ?? "main",
        at: new Date().toISOString(),
      };
      if (resumePublication) {
        const saved = state.events.findLast(
          (event) => event.type === "publication-started"
        );
        if (
          (saved.branch && saved.branch !== intent.branch) ||
          (saved.base && saved.base !== intent.base)
        )
          throw new Error(
            "The publication branch or base differs from the saved destination; inspect the saved run"
          );
      }
      state.events.push(intent);
      await persist(statePath, state);
      if (state.runRepository && publication.git.retainCommit) {
        intent.retainedRef = await publication.git.retainCommit({
          runRepository: state.runRepository,
          commit: state.currentHead,
        });
        await persist(statePath, state);
      }
      state.publication = await publishDraftPullRequest({
        publication,
        task,
        state,
        recovery: resumePublication,
      });
      state.events.push({
        type: "draft-pull-request-published",
        ...state.publication,
        at: new Date().toISOString(),
      });
      await persist(statePath, state);
    };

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
          (event) => event.type === "resume"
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
        if (
          !state?.cleanupError ||
          !state.events.some((event) => event.type === "publication-started")
        )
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

function invalidResultReason(error) {
  return `The ${error.phase} phase's <factory-result> block was still invalid after the resume: ${error.resultError}`;
}

// Several blocks are one raw text for the PR comment, each labelled so a reader can tell them apart.
function joinBlocks(blocks) {
  if (blocks.length === 1) return blocks[0];
  return blocks
    .map((block, index) => `Block ${index + 1} of ${blocks.length}:\n${block}`)
    .join("\n\n");
}

function isInvalidResultEnd(error) {
  return (
    error instanceof InvalidResultError &&
    INVALID_RESULT_PHASES.has(error.phase)
  );
}

/** The operator's recorded decision to abandon a saved execution (see abandon.mjs), if any. */
export function operatorAbandonment(state) {
  return Array.isArray(state?.events)
    ? state.events.find((event) => event?.type === "operator-abandoned")
    : undefined;
}

/**
 * Classifies a saved state for `--resume-checks`. Pure: it only reads the state.
 * A run that stopped mid-run is `running` or `failed` with a recorded run repository; it is
 * `interrupted` (resumable at checks) unless `unrecoverable` names why it is not. The reasons are
 * checked in order: initialization incomplete, implementation result missing, source-git change.
 * An operator-abandoned run is never interrupted. Anything else (including a legacy run without a run
 * repository) is neither.
 */
export function classifyRecovery(state) {
  if (operatorAbandonment(state))
    return {
      interrupted: false,
      unrecoverable: "the execution was abandoned by the operator",
    };
  const midRun =
    state.runRepository &&
    (state.status === "running" || state.status === "failed");
  if (!midRun) return { interrupted: false, unrecoverable: undefined };
  const unrecoverable =
    state.runRepository.status !== "initialized"
      ? "its initialization did not complete"
      : !state.implementationReport
        ? "the implementation result was never recorded (any work stays in the repository)"
        : state.sourceGitDiff
          ? "an unexpected source-git change ended the run"
          : undefined;
  return { interrupted: unrecoverable === undefined, unrecoverable };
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
  resumePublication
) {
  if (await exists(statePath)) {
    if (!resumeChecks && !resumePublication)
      throw new Error(
        `Task ${task.id} already has a state record; use an explicit supported resume operation`
      );
    const state = JSON.parse(await readFile(statePath, "utf8"));
    if (state.cleanupError)
      throw new Error(
        "Previous execution termination is unconfirmed; retain its work and evidence and start a new run only after verifying the execution and all children stopped"
      );
    // Nothing below changes the saved run until its recorded repository has been reopened and agrees with the
    // run's own record; a refusal names the storage and leaves it, its work and the state record untouched.
    const retained = state.runRepository
      ? `run repository at ${state.runRepository.repositoryPath} (${state.runRepository.status}) and its work are retained untouched`
      : undefined;
    // An abandoned attempt is refused here, before recovery reopens or changes anything.
    const abandonment = operatorAbandonment(state);
    if (abandonment)
      throw new Error(
        `Task ${task.id} was abandoned by the operator at ${abandonment.at}; its execution cannot be resumed and a new deliberate execution needs a new task identity${retained ? `; the ${retained}` : ""}`
      );
    // A changed source issue is refused here, before recovery reopens or changes anything. It is
    // separate from the exact execution-configuration comparison and never part of the run's identity.
    assertSourceAssociation({
      saved: state.sourceAssociation,
      supplied: suppliedSource,
      taskId: task.id,
      retained,
    });
    const identityMatches = sameIdentity(
      state.inputIdentity,
      taskContentIdentity(task)
    );
    if (resumePublication) {
      const problem = publicationRecoveryProblem(state);
      if (
        problem ||
        !suppliedSource ||
        !state.sourceAssociation ||
        state.taskId !== task.id ||
        !identityMatches ||
        !sameIdentity(
          resumeExecutionConfig(state.executionConfig),
          executionConfig
        )
      )
        throw new Error(
          problem ??
            "Saved publication does not match this issue, task or execution configuration; inspect the saved run"
        );
      const intent = publicationIntent(state);
      const reportOnly = isReportOnlyRecovery(state);
      const reopened = reopenRunRepository?.(
        state.runRepository,
        intent.commit === state.currentHead ? intent.retainedRef : undefined
      );
      if (reopened?.currentHead !== state.currentHead)
        throw new Error(
          "The retained run repository does not match the exact publication commit; inspect the saved run and restore its retained storage"
        );
      state.events.push({
        type: "resume",
        operation: "publication",
        reportOnly,
        commit: state.currentHead,
        priorOutcome: {
          status: state.status,
          phase: state.failedPhase ?? state.failedStage ?? state.currentPhase,
          error: state.error,
          findings: state.findings,
          finishedAt: state.finishedAt,
          writerIdentity: state.writerIdentity,
        },
        at: new Date().toISOString(),
      });
      state.status = "running";
      state.currentPhase = "checks";
      delete state.finishedAt;
      delete state.findings;
      delete state.error;
      delete state.failedPhase;
      delete state.failedStage;
      delete state.publicationNeedsAttention;
      state.checkAttempts ??= [];
      await persist(statePath, state);
      return state;
    }
    const lastHistory = state.history?.at(-1);
    if (state.executionConfig?.readinessOnly === true)
      throw new Error(
        "Saved readiness-only runs cannot be resumed; start a new run or abandon the saved execution"
      );
    const lastFailedChecks =
      lastHistory?.phase === "checks" &&
      lastHistory.status === "completed" &&
      lastHistory.result?.result === "failed";
    // An independent run's repository outlives the process, so a run that stopped mid-run (left `running` by a
    // crash, or `failed` in a later phase) can resume at checks once its implementation result is on record.
    // Anything earlier would need the model again, and unexpected source-git changes are never resumed over.
    const { interrupted, unrecoverable } = classifyRecovery(state);
    if (
      state.taskId !== task.id ||
      !identityMatches ||
      !sameIdentity(state.coordinatorIdentity, coordinatorIdentity) ||
      !sameIdentity(
        resumeExecutionConfig(state.executionConfig),
        executionConfig
      ) ||
      !(interrupted || (state.status === "checks-failed" && lastFailedChecks))
    ) {
      throw new Error(
        `--resume-checks requires the matching task identity and a saved checks-failed state${retained ? `, or an interrupted run whose implementation result is recorded${unrecoverable ? ` (not recoverable: ${unrecoverable})` : ""}; the ${retained}` : ""}`
      );
    }
    requireHead(state.currentHead, "saved current head");
    if (state.runRepository) {
      if (!reopenRunRepository)
        throw new Error(
          `Cannot recover: no run repository reopen capability was supplied and the source checkout is never a fallback; the ${retained}`
        );
      if (state.runRepository.currentHead !== state.currentHead)
        throw new Error(
          `Saved run repository at ${state.runRepository.repositoryPath} records head ${state.runRepository.currentHead} but the run's head is ${state.currentHead}; the repository and its work are retained untouched`
        );
      const reopened = reopenRunRepository(state.runRepository);
      if (reopened.currentHead !== state.currentHead) {
        // The model's commit was made but the state was not saved before the interruption.
        if (!interrupted)
          throw new Error(
            `Saved run repository at ${state.runRepository.repositoryPath} is at ${reopened.currentHead} but the run's head is ${state.currentHead}; the repository and its work are retained untouched`
          );
        state.events ??= [];
        state.events.push({
          type: "head-reconciled",
          from: state.currentHead,
          to: reopened.currentHead,
          at: new Date().toISOString(),
        });
        state.currentHead = reopened.currentHead;
        state.runRepository.currentHead = reopened.currentHead;
      }
      if (interrupted) {
        state.events ??= [];
        state.events.push({
          type: "interrupted-run-recovered",
          priorStatus: state.status,
          priorPhase: state.failedPhase ?? state.currentPhase,
          at: new Date().toISOString(),
        });
        delete state.failedPhase;
      }
    }
    state.status = "running";
    state.currentPhase = "checks";
    state.checkAttempts ??= [];
    state.events ??= [];
    state.events.push({
      type: "resume",
      operation: "checks",
      intervention:
        typeof intervention === "string" && intervention.length > 0
          ? intervention
          : null,
      at: new Date().toISOString(),
    });
    reportRecoveries.add(state);
    delete state.finishedAt;
    delete state.findings;
    delete state.error;
    await persist(statePath, state);
    return state;
  }
  if (resumePublication)
    throw new Error(
      "No saved implementation publication exists; inspect the issue's task record"
    );
  if (resumeChecks)
    throw new Error(`No saved checks-failed state exists for task ${task.id}`);

  const state = {
    taskId: task.id,
    status: "running",
    currentPhase: "accepted",
    inputIdentity: taskContentIdentity(task),
    coordinatorIdentity,
    executionConfig,
    currentHead: task.input.head,
    startingCommit: task.input.head,
    correctionCycles: 0,
    reviewedHeads: [],
    checkAttempts: [],
    events: [
      { type: "task-started", at: new Date().toISOString() },
      ...(typeof intervention === "string" && intervention.length > 0
        ? [
            {
              type: "operator-intervention",
              note: intervention,
              at: new Date().toISOString(),
            },
          ]
        : []),
    ],
    history: [],
    startedAt: new Date().toISOString(),
  };
  await persist(statePath, state);
  return state;
}

function publicationIntent(state) {
  return state.events?.findLast(
    (event) => event.type === "publication-started"
  );
}

function isReportOnlyRecovery(state) {
  return (
    state.history?.some((entry) => entry.phase === "review") &&
    state.publication?.pullRequest &&
    state.publication?.commit === state.currentHead &&
    (state.status === "human-review" ||
      state.events?.some(
        (event) =>
          event.type === "resume" &&
          event.operation === "publication" &&
          event.reportOnly
      ))
  );
}

export function publicationRecoveryProblem(state) {
  const intent = publicationIntent(state);
  const reported = ["published", "updated", "already-current"].includes(
    state.report?.status
  );
  const reportOnly = isReportOnlyRecovery(state);
  if (
    !intent ||
    !state.implementationReport ||
    !state.sourceAssociation ||
    state.pullRequestReview ||
    state.sourceGitDiff ||
    state.cleanupError ||
    operatorAbandonment(state) ||
    !["failed", "checks-failed", "human-review"].includes(state.status) ||
    (state.history?.some((entry) => entry.phase === "review") && !reportOnly) ||
    (state.status === "human-review" && reported)
  )
    return "Saved run has no eligible unfinished implementation publication; inspect its recorded outcome";
  if (
    state.runRepository?.status !== "initialized" ||
    !/^[a-f0-9]{40}$/u.test(state.currentHead ?? "") ||
    (!reportOnly && state.currentHead !== intent.commit) ||
    state.currentHead !== state.runRepository.currentHead
  )
    return "The exact publication commit is unavailable in the saved run; inspect and restore its retained storage";
  return undefined;
}

export function publicationNeedsOperator(state) {
  if (state.publicationNeedsAttention) return true;
  // Older records entered the publisher directly from checks and had no separate attention projection.
  return (
    state.status === "failed" &&
    state.failedPhase === "checks" &&
    !state.history?.some((entry) => entry.phase === "review") &&
    state.events?.some((event) => event.type === "publication-started") ===
      true &&
    !operatorAbandonment(state)
  );
}

function resumeExecutionConfig(saved) {
  if (saved?.readinessOnly !== false) return saved;
  const { readinessOnly: _readinessOnly, ...configuration } = saved;
  return configuration;
}

export async function captureCoordinatorIdentity() {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const git = (args, options = {}) =>
    execFileSync("git", args, {
      cwd: repositoryRoot,
      env: gitChildEnv(),
      ...options,
    });
  const commit = git(["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const status = git([
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "-z",
  ]).toString("utf8");
  if (status.length === 0) return { commit, dirty: false, dirtyDigest: null };
  const statusLines = status.split("\0").filter(Boolean);
  const trackedChanges = statusLines
    .filter((line) => !line.startsWith("??"))
    .map((line) => line.slice(0, 2));
  const untrackedPaths = statusLines
    .filter((line) => line.startsWith("??"))
    .map((line) => line.slice(3));

  const digest = createHash("sha256");
  digest.update(status);
  digest.update(git(["diff", "--binary", "HEAD", "--"]));
  const untracked = git([
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]).toString("utf8");
  for (const path of untracked.split("\0").filter(Boolean)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Hash paths in order because each update mutates the same digest.
    await addPathToDigest(digest, repositoryRoot, path);
  }
  return {
    commit,
    dirty: true,
    dirtyDigest: digest.digest("hex"),
    trackedChanges,
    untrackedPaths,
  };
}

async function addPathToDigest(digest, repositoryRoot, path) {
  const entryPath = join(repositoryRoot, path);
  const info = await lstat(entryPath);
  digest.update(
    `\0${path}\0${info.isSymbolicLink() ? "symlink" : info.isDirectory() ? "directory" : "file"}\0`
  );
  if (info.isSymbolicLink()) {
    digest.update(await readlink(entryPath));
    return;
  }
  if (info.isDirectory()) {
    for (const name of (await readdir(entryPath)).sort()) {
      if (name === ".git") continue;
      // oxlint-disable-next-line eslint/no-await-in-loop -- Hash sorted descendants in order to keep coordinator identity deterministic.
      await addPathToDigest(digest, repositoryRoot, join(path, name));
    }
    return;
  }
  digest.update(await readFile(entryPath));
}

function taskContentIdentity(task) {
  return {
    head: task.input.head,
    title: task.title ?? null,
    request: task.request ?? null,
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sameIdentity(left, right) {
  return canonicalJson(left) === canonicalJson(right);
}

async function finish(statePath, state, status, details = {}) {
  state.status = status;
  state.currentPhase = "finished";
  state.finishedAt = new Date().toISOString();
  Object.assign(state, details);
  if (state.failedStage === "publication-recovery-checks")
    state.publicationNeedsAttention = true;
  await persist(statePath, state);
  terminalObservations.set(state, {
    start: state.startedAt,
    end: state.finishedAt,
    outcome: state.status,
  });
  const report = reportTargets.get(state);
  if (report && (!state.report || reportRecoveries.has(state))) {
    if (state.report && reportRecoveries.has(state)) {
      state.reportHistory ??= [];
      state.reportHistory.push(state.report);
    }
    // Reports are reconciled after supported recovery; failures never change the run outcome.
    state.report = await reportRun({ report, state });
    if (
      state.report.status === "failed" &&
      state.publication?.pullRequest &&
      state.events.some((event) => event.type === "publication-started")
    )
      state.publicationNeedsAttention = true;
    await persist(statePath, state);
  }
  return state;
}

const reportTargets = new WeakMap();
const reportRecoveries = new WeakSet();
// Invocation-local facts only: never reconstruct a root from a recovered record.
const terminalObservations = new WeakMap();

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
        owner = `task ${current.taskId}, pid ${current.pid}${current.cleanupError ? `; ${current.cleanupError}` : ""}`;
      } catch {
        owner = "an unreadable lease";
      }
      throw new Error(
        `Another task holds the single-active-task lease (${owner})`,
        { cause: error }
      );
    }
    throw error;
  }
  await handle.writeFile(
    JSON.stringify({
      taskId,
      pid: process.pid,
      token,
      acquiredAt: new Date().toISOString(),
    })
  );
  await handle.close();
  return { path, token };
}

export async function releaseLease(lock, taskId) {
  try {
    const owner = JSON.parse(await readFile(lock.path, "utf8"));
    if (owner.taskId === taskId && owner.token === lock.token) {
      if (lock.cleanupError) {
        await writeFile(
          lock.path,
          JSON.stringify({ ...owner, cleanupError: lock.cleanupError }),
          { mode: 0o600 }
        );
        return;
      }
      await rm(lock.path);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function persist(path, state) {
  // The recorded repository head follows the run's head, so a saved run can be reopened at it.
  if (state.runRepository && state.currentHead)
    state.runRepository.currentHead = state.currentHead;
  await saveRecordAtomically(path, `${JSON.stringify(state, null, 2)}\n`);
}

async function writePhaseEvidence(
  stateDirectory,
  taskId,
  phase,
  attempt,
  evidence
) {
  const directory = join(stateDirectory, "evidence", taskId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const filename = `${phase}-attempt-${String(attempt).padStart(3, "0")}-${randomUUID()}.json`;
  const path = join(directory, filename);
  const artifact = serializeEvidence(evidence);
  await writeFile(
    path,
    `${JSON.stringify({ format: "software-factory-phase-evidence/v1", ...artifact }, null, 2)}\n`,
    {
      mode: 0o600,
      flag: "wx",
    }
  );
  return {
    path: `evidence/${taskId}/${filename}`,
    capturedAt: new Date().toISOString(),
  };
}

function serializeEvidence(value) {
  const seen = new WeakMap();
  let nextReference = 1;
  let visited = 0;
  const encode = (item, depth = 0) => {
    if (item === undefined) return { $type: "undefined" };
    if (item === null || typeof item === "string" || typeof item === "boolean")
      return item;
    if (typeof item === "number")
      return Number.isFinite(item)
        ? item
        : { $type: "number", value: String(item) };
    if (typeof item === "bigint")
      return { $type: "bigint", value: String(item) };
    if (typeof item === "symbol")
      return { $type: "symbol", description: item.description ?? null };
    if (typeof item === "function")
      return { $type: "function", name: item.name || null };
    if (depth >= 32) return { $type: "depth-limit" };
    if (++visited > 100000) return { $type: "node-limit" };
    if (seen.has(item))
      return { $type: "circular-reference", reference: seen.get(item) };
    const reference = nextReference++;
    seen.set(item, reference);
    if (item instanceof Error) {
      const fields = Object.create(null);
      for (const key of Reflect.ownKeys(item)) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        const field =
          typeof key === "string" ? key : `[symbol:${key.description ?? ""}]`;
        fields[field] =
          descriptor && "value" in descriptor
            ? encode(descriptor.value, depth + 1)
            : {
                $type: "accessor",
                enumerable: Boolean(descriptor?.enumerable),
              };
      }
      for (const key of ["name", "message", "stack", "cause"]) {
        if (!(key in fields) && key in item)
          fields[key] = encode(item[key], depth + 1);
      }
      return { $type: "Error", reference, fields };
    }
    if (item instanceof Date)
      return {
        $type: "Date",
        value: Number.isNaN(item.valueOf()) ? "invalid" : item.toISOString(),
      };
    if (Array.isArray(item))
      return item.map((child) => encode(child, depth + 1));
    const fields = Object.create(null);
    for (const key of Reflect.ownKeys(item)) {
      if (typeof key !== "string") continue;
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor?.enumerable) continue;
      fields[key] =
        descriptor && "value" in descriptor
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
  if (!task || typeof task !== "object")
    throw new Error("Task must be a JSON object");
  if (typeof task.id !== "string" || !TASK_ID.test(task.id)) {
    throw new Error(
      "Task id must contain 1–64 lowercase letters, digits, or hyphens"
    );
  }
  if (!task.input || typeof task.input !== "object")
    throw new Error("Task input identity is required");
  if (!headOptional) requireHead(task.input.head, "input head");
}

function requireHead(value, name) {
  if (
    typeof value !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
  ) {
    throw new Error(
      `${name} must be a full 40- or 64-character lowercase Git object id`
    );
  }
  return value;
}

// The shared shape rules (result-shape.mjs) run first; the runner already applies them to the model's block, so a
// rejection here is a runner bug and ends the run `failed`. The `result` values this accepts beyond the model's own.
const ENGINE_RESULTS = {
  review: ["reviewed", "approved", "blocking", "question"],
  checks: ["passed", "failed", "question"],
};

function normalizeResult(phase, value, { requirePullRequest = false } = {}) {
  const shapeError = resultShapeError(phase, value, {
    allowedResults: ENGINE_RESULTS[phase],
  });
  if (shapeError) throw new Error(shapeError);
  if (phase === "implementation" || phase === "correction") {
    const narrative = {
      ...(typeof value.summary === "string" && value.summary
        ? { summary: value.summary }
        : {}),
      ...(Array.isArray(value.choices) && value.choices.length
        ? { choices: requireStrings(value.choices, `${phase} choices`) }
        : {}),
      ...(typeof value.blocker === "string" && value.blocker
        ? { blocker: value.blocker }
        : {}),
    };
    if (value.result === "question") {
      return {
        result: "question",
        questions: requireStrings(value.questions, `${phase} questions`),
        // A question may follow edits; the head then records the edited commit.
        ...(value.head !== undefined
          ? { head: requireHead(value.head, `${phase} head`) }
          : {}),
        ...narrative,
        ...(typeof value.diffSummary === "string" && value.diffSummary
          ? { diffSummary: value.diffSummary }
          : {}),
      };
    }
    const head = requireHead(value.head, `${phase} head`);
    let pullRequestText = {};
    if (phase === "implementation" && requirePullRequest) {
      try {
        pullRequestText = requirePullRequestText(value);
      } catch (error) {
        const blocker = error instanceof Error ? error.message : String(error);
        return {
          result: "question",
          head,
          questions: [blocker],
          blocker,
          ...narrative,
        };
      }
    }
    return {
      result: "implemented",
      head,
      ...pullRequestText,
      ...narrative,
    };
  }
  if (phase === "checks") {
    return {
      result: value.result,
      ...(value.findings
        ? {
            findings: requireStrings(value.findings, "check findings", {
              allowEmpty: true,
            }),
          }
        : {}),
      ...(Array.isArray(value.diagnostics)
        ? {
            diagnostics: requireStrings(
              value.diagnostics,
              "check diagnostics",
              { allowEmpty: true }
            ),
          }
        : {}),
      ...(value.result === "question"
        ? { questions: requireStrings(value.questions, "check questions") }
        : {}),
    };
  }
  if (
    phase === "review" &&
    (value.result === "reviewed" ||
      (value.result === "question" && value.reviewedHead === undefined))
  ) {
    return {
      result: value.result,
      ...(value.head !== undefined
        ? { head: requireHead(value.head, "review head") }
        : {}),
      ...(value.reviewedHead !== undefined
        ? { reviewedHead: requireHead(value.reviewedHead, "reviewed head") }
        : {}),
      ...(typeof value.summary === "string" && value.summary
        ? { summary: value.summary }
        : {}),
      ...(value.result === "reviewed" && value.prBody !== undefined
        ? optionalReviewBody(value)
        : {}),
      ...(value.result === "question"
        ? { questions: requireStrings(value.questions, "review questions") }
        : {}),
    };
  }
  if (phase === "review") {
    const result = {
      reviewedHead: requireHead(value.reviewedHead, "reviewed head"),
      result: value.result,
      ...(value.findings
        ? {
            findings: requireStrings(value.findings, "review findings", {
              allowEmpty: true,
            }),
          }
        : {}),
      ...(value.result === "question"
        ? { questions: requireStrings(value.questions, "review questions") }
        : {}),
    };
    if (value.result === "blocking" && !result.findings?.length) {
      throw new Error("Blocking review must include at least one finding");
    }
    return result;
  }
  throw new Error(`Unknown task phase: ${phase}`);
}

function requirePullRequestText(value) {
  for (const field of ["prTitle", "prBody"]) {
    if (typeof value[field] !== "string" || !value[field].trim())
      throw new Error(`Result requires a non-empty ${field}`);
  }
  if (/[\r\n]/u.test(value.prTitle))
    throw new Error("prTitle must be a single line");
  requirePullRequestBody(value.prBody);
  return { prTitle: value.prTitle, prBody: value.prBody };
}

function requirePullRequestBody(body) {
  if (typeof body !== "string" || !body.trim())
    throw new Error("Result requires a non-empty prBody");
  if (/<!--[ \t]*software-factory-/iu.test(body))
    throw new Error("prBody cannot contain coordinator-owned factory markers");
  if (
    /^[ \t]*(?:close|fix|resolve)(?:s|d)?[ \t]+(?:#[0-9]+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9]+)(?:\s|$)/imu.test(
      body
    )
  )
    throw new Error("prBody cannot contain GitHub issue-closing directives");
  for (const heading of ["Summary", "Evidence", "Merge Danger"]) {
    if (!new RegExp(`^## ${heading}\\s*$`, "mu").test(body))
      throw new Error(`prBody must include the template heading: ${heading}`);
  }
  return body;
}

function optionalReviewBody(value) {
  try {
    return { prBody: requirePullRequestBody(value.prBody) };
  } catch (error) {
    return {
      prTextError: error instanceof Error ? error.message : String(error),
    };
  }
}

function requireStrings(values, name, { allowEmpty = false } = {}) {
  if (
    !Array.isArray(values) ||
    (!allowEmpty && values.length === 0) ||
    values.some((value) => typeof value !== "string" || value.length === 0)
  ) {
    throw new Error(
      `${name} must be ${allowEmpty ? "an array" : "a non-empty array"} of non-empty strings`
    );
  }
  return values;
}
