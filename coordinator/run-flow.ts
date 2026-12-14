// The main flow of a run and its error finalization: start or resume, implement, check, correct, publish and review, and
// how a failure ends the run. Called once by `runTask` where this flow was written, inside its lease and cleanup.
import { isInvalidResultEnd } from "./invalid-result-ending.ts";
import { persist, writePhaseEvidence } from "./run-persistence.ts";
import { checksFailed, finish, humanStop } from "./run-outcome.ts";
import { stoppedForHuman, type ChangeResult } from "./phase-result.ts";
import { setupFinding } from "./sandbox-setup.ts";
import { sourceGitChangesFrom } from "./source-git-guard.ts";
import { publishDraftPullRequest } from "./publication.ts";
import { MAX_CORRECTION_CYCLES } from "./check-correction.ts";
import { publicationIntent } from "./recovery-classification.ts";
import type { RunFlowScope } from "./run-flow-types.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import {
  WORKFLOW_FILES_NEED_HUMAN,
  WorkflowFilesNeedHuman,
} from "./workflow-files-need-human.ts";
import { errorMessageText } from "./error-output.ts";

const SOURCE_GIT_PREVIEW_LINES = 10;

export async function runFlow({
  state,
  statePath,
  stateDirectory,
  task,
  resumeChecks,
  resumePublication,
  reviewPullRequest,
  publication,
  initializeRunRepository,
  recordRunRepository,
  phase,
  acceptOnce,
  attributedChecks,
  correct,
  correctIfNeeded,
  rangeRejected,
  finalReview,
  endOnInvalidResult,
  publish,
}: RunFlowScope): Promise<SavedRun> {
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
        (event: { type?: string } | undefined) => event?.type === "resume",
      );
      await acceptOnce();
      const checks = await phase("checks", { head: state.currentHead });
      const rejected =
        checks.result === "passed" ? await rangeRejected(checks) : null;
      if (checks.result !== "passed" || rejected)
        return await finish(
          statePath,
          state,
          "checks-failed",
          checksFailed(state, {
            failedStage: "publication-recovery-checks",
            findings: rejected?.findings ?? checks.findings ?? [],
          }),
        );
      if (!recovery)
        throw new Error(
          "The saved run records no publication resume; inspect the saved run",
        );
      if (recovery.reportOnly) {
        state.currentPhase = "publication";
        const intent = publicationIntent(state)!;
        if (!state.publication)
          throw new Error(
            "The saved run records no publication to report on; inspect the saved run",
          );
        if (
          intent.branch !== state.publication.branch ||
          intent.base !== (publication?.base ?? "main")
        )
          throw new Error(
            "The publication branch or base differs from the saved destination; inspect the saved run",
          );
        await publishDraftPullRequest({
          publication: publication as Parameters<
            typeof publishDraftPullRequest
          >[0]["publication"],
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
      if (stoppedForHuman(implementation)) {
        if (implementation.head) state.currentHead = implementation.head;
        return await finish(
          statePath,
          state,
          "needs-human",
          humanStop(implementation),
        );
      }
      // Both remaining kinds carry the commit `normalizeResult` validated.
      state.currentHead = implementation.head;
      if (implementation.result === "invalid-pr-text")
        return await finish(statePath, state, "needs-human", {
          reasonKind: "invalid-pr-text",
          reasonPhase: "implementation",
          reason: implementation.prTextError,
        });
      // Every other kind ended above, so a new `ChangeResult` kind fails typecheck here until the flow handles it.
      const implemented: Extract<ChangeResult, { result: "implemented" }> =
        implementation;
      state.prTitle = implemented.prTitle;
      state.prBody = implemented.prBody;
      await persist(statePath, state);
    }

    while (true) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
      const checks = await attributedChecks(state.currentHead);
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
      // The reviewed head is required here for every result but a question or blocked that names none, so a `reviewed`
      // result without one throws. The final review (`review-publication.ts`) lets a missing reviewed head pass for
      // every result. Whether the two should agree is decided in #789 (③); until then both stay as they are.
      const stopped = stoppedForHuman(review);
      if (
        (!stopped || review.reviewedHead !== undefined) &&
        review.reviewedHead !== state.currentHead
      )
        throw new Error("Review identity does not match the current head");
      // A new review result fails typecheck at the `never` below until the flow handles it.
      switch (review.result) {
        case "reviewed":
        case "question":
        case "blocked":
          // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
          return await finalReview({ review, publish: false });
        case "approved":
        case "blocking": {
          state.reviewedHeads.push({ head: state.currentHead });
          // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
          await persist(statePath, state);

          if (review.result === "approved") {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
            return await finish(statePath, state, "human-review", {
              findings: [],
            });
          }
          if (state.correctionCycles >= MAX_CORRECTION_CYCLES) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
            return await finish(statePath, state, "human-review", {
              findings: review.findings,
            });
          }

          // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
          const ended = await correct(review.findings);
          if (ended) return ended;
          break;
        }
        default: {
          // The old flow pushed the reviewed head and saved it before throwing on an unsupported result; keep that order.
          state.reviewedHeads.push({ head: state.currentHead });
          // oxlint-disable-next-line eslint/no-await-in-loop -- Complete the current state transition before checking or correcting its successor.
          await persist(statePath, state);
          const unhandled: never = review;
          throw new Error(
            `Unsupported review result: ${(unhandled as { result: string }).result}`,
          );
        }
      }
    }
    // oxlint-disable-next-line typescript/no-explicit-any -- the handler probes the thrown value with `?.` and no check narrows it, until #371
  } catch (caught: any) {
    let error = caught;
    if (isInvalidResultEnd(error)) {
      try {
        return await endOnInvalidResult(error);
      } catch (endError) {
        // The end itself could not be recorded (state write, abort): that is a failure of the run, as for any phase.
        error = endError;
      }
    }
    // Setup failed before the model started, on the commit it names or else the starting commit. End like a failing check.
    if (error?.setupFailure) {
      const finding = setupFinding(error.setupFailure, { withOutput: false });
      return await finish(
        statePath,
        state,
        "checks-failed",
        checksFailed(state, {
          failedStage: "setup",
          ...(error.setupFailure.hint
            ? { error: error.setupFailure.hint }
            : {}),
          ...(resumePublication ? { publicationNeedsAttention: true } : {}),
          setupFailure: {
            ...error.setupFailure,
            commit:
              error.setupFailure.commit ??
              state.startingCommit ??
              task.input.head,
          },
          findings: [finding],
        }),
      );
    }
    state.error = errorMessageText(error);
    // A sandboxed phase that changed the source repository's git data (nothing is restored): the full diff is
    // run evidence, and the state and report keep a short preview with a pointer to it.
    const changes = sourceGitChangesFrom(error);
    if (changes) {
      const failed = state.history.at(-1);
      const evidence = await writePhaseEvidence(
        stateDirectory,
        task.id,
        "source-git-diff",
        failed?.attempt ?? 1,
        { changes },
      );
      failed?.evidence?.push(evidence);
      state.sourceGitChanges = changes.slice(0, SOURCE_GIT_PREVIEW_LINES);
      state.sourceGitDiff = {
        path: evidence.path,
        lines: changes.length,
      };
    }
    // finish() moves currentPhase to "finished"; keep the phase that failed.
    state.failedPhase = state.currentPhase;
    // A workflow-file refusal pushed nothing and its report gives the manual steps, so publication needs no recovery.
    if (error instanceof WorkflowFilesNeedHuman) {
      state.failedStage = WORKFLOW_FILES_NEED_HUMAN;
      state.publicationNeedsAttention = false;
    } else if (state.currentPhase === "publication" || resumePublication)
      state.publicationNeedsAttention = true;
    await finish(statePath, state, "failed");
    throw error;
  }
}
