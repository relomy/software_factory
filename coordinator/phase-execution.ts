// One phase of a run, end to end: the history entry, the runner call, the saved result and the observation, plus the
// small records a phase's runner writes into the saved run. One factory per run, called by `runTask` where these
// closures were defined, after the saved run is loaded.
import { resolve } from "node:path";
import { isSourceAssociation } from "./activity.ts";
import { isInvalidResultEnd } from "./invalid-result-ending.ts";
import { persist, writePhaseEvidence } from "./run-persistence.ts";
import {
  normalizeResult,
  type ChangeResult,
  type ChecksResult,
  type PhaseName,
  type PhaseResult,
  type ReviewResult,
} from "./phase-result.ts";
import { assertModelSelection } from "./model-selection.ts";
import { transientCauseOf } from "./transient-fault.ts";
import { parseRunRepository } from "./saved-run-validation.ts";
import type {
  HistoryEntry,
  PhaseContext,
  PhaseExecutionScope,
} from "./phase-execution-types.ts";
import { errorMessageText } from "./error-output.ts";
import { assessReview } from "./review-evidence.ts";
import { auditRepairPrompt } from "./review-audit.ts";
import type { ReviewFindingSet } from "./review-findings.ts";
import { reviewGateOf } from "./review-gate.ts";
import { diffTestFiles, movedTestFiles } from "./review-diff-tests.ts";
import { hostGit } from "./host-git.ts";
import type { StandardsReviewRecord } from "./standards-review-comment.ts";
import {
  reviewSessionCommands,
  upsertSession,
  type ModelCommandsRecord,
} from "./model-commands.ts";
import { closesOf, reviewPullRequest } from "./review-pull-request.ts";
import { makeFixChecking } from "./phase-execution/fix-checking.ts";
import type { ExtraCorrection, WorkspaceRecord } from "./run-task-types.ts";

export function makePhaseExecution({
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
  checkFixes,
}: PhaseExecutionScope) {
  // `reviewed` is the structured part of a `reviewed` result, given for that result only: the findings are kept with the
  // counts the gate is tuned on, zero when it has none.
  const recordReviewNarrative = (
    { summary, details }: { summary?: string; details?: string },
    reviewed?: ReviewFindingSet,
    repairs?: number,
  ) => {
    state.reviewSummary = summary ?? null;
    state.reviewDetails = details ?? null;
    if (reviewed) {
      state.reviewFindings = [...(reviewed.findings ?? [])];
      state.reviewCriteria = [...(reviewed.criteria ?? [])];
      state.reviewGate = reviewGateOf(reviewed, repairs);
      if (reviewed.prReview) state.reviewPrReview = true;
      if (reviewed.audit) state.reviewAudit = reviewed.audit;
      state.reviewAuditFlags = [...(reviewed.auditFlags ?? [])];
    }
  };

  // The test files of the diff the reviewer is told to read, from the run repository; undefined when it cannot be listed.
  const reviewDiffRange = (head: string | undefined) => {
    const repository = state.runRepository?.repositoryPath;
    const base = String(
      state.pullRequestReview?.mergeBase ?? state.startingCommit ?? "",
    );
    const to =
      head ??
      (typeof state.currentHead === "string" ? state.currentHead : undefined);
    return repository && base && to
      ? { repository: String(repository), base, to: String(to) }
      : undefined;
  };
  const reviewDiffTestFiles = (head: string | undefined) => {
    const range = reviewDiffRange(head);
    return range
      ? diffTestFiles(hostGit, range.repository, range.base, range.to)
      : undefined;
  };
  // The diff's test files that are moves: renames with unchanged assertions, which the audit asks no row for.
  const reviewMovedTestFiles = (head: string | undefined) => {
    const range = reviewDiffRange(head);
    return range
      ? movedTestFiles(hostGit, range.repository, range.base, range.to)
      : [];
  };

  // The pull request body the review read, when the run has one.
  const reviewBody = () => {
    const body = reviewPullRequest(state, task, closesOf(publication))?.body;
    return typeof body === "string" ? body : undefined;
  };

  // The review's one correction turn is also how a result that lacks its audit, or the red evidence for an added test
  // file, goes back to the model in the same session (the mechanism the screenshot check uses). A caller's own claim on
  // the turn is added to the prompt, so neither is lost. What is still missing after it is flagged, not held.
  const auditPromptOf = (output: unknown) => {
    const head = (output as { head?: unknown } | null)?.head;
    return auditRepairPrompt(
      output,
      reviewDiffTestFiles(typeof head === "string" ? head : undefined),
      reviewMovedTestFiles(typeof head === "string" ? head : undefined),
    );
  };
  const auditCorrection =
    (other: ExtraCorrection | undefined): ExtraCorrection =>
    async (output) => {
      const prompt = auditPromptOf(output);
      const theirs = await other?.(output);
      if (!prompt) return theirs;
      return {
        prompt: theirs ? `${prompt}\n\n${theirs.prompt}` : prompt,
        onUnusableReply: theirs?.onUnusableReply,
      };
    };

  const recordSourceGitNotes = async (lines: string[]) => {
    state.sourceGitInformational = [
      ...new Set([...(state.sourceGitInformational ?? []), ...lines]),
    ];
    await persist(statePath, state);
  };
  // Hook presence is recorded so a commit that ran without the repository hooks is never silent.
  const recordSandboxHooks = async (outcome: unknown) => {
    state.sandboxHooks = outcome;
    await persist(statePath, state);
  };

  // Sandcastle output suppression is recorded for diagnosis.
  const recordSandcastleIgnore = async (outcome: unknown) => {
    state.sandcastleIgnore = outcome;
    await persist(statePath, state);
  };

  // How the task worktree was opened, first open only: a later phase reopens the worktree the first one made.
  const recordWorkspace = async (workspace: WorkspaceRecord) => {
    if (state.workspace) return;
    state.workspace = workspace;
    await persist(statePath, state);
  };

  // The independent run repository is the root of every phase. Its metadata is saved before any dependent
  // execution, and a failure keeps whatever storage exists: there is no fallback to the source checkout.
  const recordRunRepository = async (metadata: object) => {
    state.runRepository = parseRunRepository(metadata);
    await persist(statePath, state);
  };
  const recordTaskWorkspace = async (path: string) => {
    if (!state.runRepository)
      throw new Error(
        `Cannot record the task workspace ${path}: the saved run has no run repository; inspect the saved run`,
      );
    state.runRepository.taskWorkspace = path;
    await persist(statePath, state);
  };
  const fixChecking = makeFixChecking({ state, statePath, checkFixes });

  // One overload per family, as `PhaseCall` states them; the implementation returns the union of them.
  function phase(
    name: "implementation" | "correction",
    context?: PhaseContext,
  ): Promise<ChangeResult>;
  function phase(name: "review", context?: PhaseContext): Promise<ReviewResult>;
  function phase(name: "checks", context?: PhaseContext): Promise<ChecksResult>;
  async function phase(
    name: PhaseName,
    context: PhaseContext = {},
  ): Promise<PhaseResult> {
    // Where the phase starts: the attempt it will be and the head it works from, read before it can change either.
    const attempt =
      state.history.filter((entry) => entry.phase === name).length + 1;
    const startHead = context.head ?? state.currentHead;
    try {
      return await runPhase(name, context);
    } catch (error) {
      const cause = await retryableFault(error, startHead);
      if (!cause) throw error;
      // The one automatic retry of a transient fault (ADR 0009): recorded first, the failed attempt and everything else
      // kept, then the same phase with the same input. It starts no new run, so `runNumber` is untouched.
      (state.automaticRetries ??= []).push({
        phase: name,
        attempt,
        cause,
        at: new Date().toISOString(),
      });
      await persist(statePath, state);
      return await runPhase(name, context);
    }
  }

  // The cause of a fault this run may retry once, else undefined: a transient cause (a closed list matched at its
  // origin), no retry spent yet in this run, the run's abort (its deadline) not reached, and a task workspace the phase
  // left as it found it, so repeating the phase repeats an idempotent step. A phase never writes to GitHub:
  // publication, the review comment and the report are not phases, so they are never retried here.
  async function retryableFault(error: unknown, startHead: string) {
    const cause = transientCauseOf(error);
    // The review's checks on its fix commits spend no retry; the review's own stays unspent.
    if (
      !cause ||
      fixChecking.running() ||
      state.automaticRetries?.length ||
      signal?.aborted
    )
      return undefined;
    return (await leftNothingBehind(startHead)) ? cause : undefined;
  }

  // Whether the run repository's task workspace holds nothing the failed phase made: its head is the phase's starting
  // head and its worktree is clean. This reads the repository, never the thrown error, because only some error paths
  // carry the model's work. A run with no run repository has no sandbox work to leave. A repository that cannot be
  // inspected, or a run with no way to inspect it, is not known to be untouched.
  async function leftNothingBehind(startHead: string) {
    const repository = state.runRepository;
    if (!repository) return true;
    if (!options.inspectTaskWorkspace) return false;
    try {
      const { head, dirty } = await options.inspectTaskWorkspace(repository);
      return head === startHead && !dirty;
    } catch {
      return false;
    }
  }

  async function runPhase(
    name: PhaseName,
    context: PhaseContext,
  ): Promise<PhaseResult> {
    const modelSelection =
      state.executionConfig?.modelSelection ?? options.modelSelection ?? null;
    if (name !== "checks" && state.executionConfig?.runner === "sandcastle")
      assertModelSelection(modelSelection);
    state.currentPhase = name;
    if (name === "review") {
      delete state.reviewSummary;
      delete state.reviewDetails;
      delete state.reviewFindings;
      delete state.reviewCriteria;
      delete state.reviewGate;
      delete state.reviewAudit;
      delete state.reviewAuditFlags;
      delete state.reviewPrReview;
      delete state.standardsReview;
      delete state.reviewFixedPaths;
      delete state.reviewFixChecksNote;
      delete state.reviewCommentPosted;
      delete state.reviewCommentId;
      delete state.reviewScreenshots;
      delete state.unmetVisualEvidenceNote;
    }
    const historyEntry: HistoryEntry = {
      phase: name,
      status: "started",
      attempt:
        state.history.filter((entry: { phase: string }) => entry.phase === name)
          .length + 1,
      at: new Date().toISOString(),
    };
    state.history.push(historyEntry);
    await persist(statePath, state);

    // A review of a pull request (`--review-pr`, ADR 0019) is one page of prose, a list and a fix, not the audit.
    const prReview = name === "review" && Boolean(state.pullRequestReview);
    try {
      let discussion;
      if (name === "review" && discussionReader) {
        try {
          discussion = await discussionReader({
            sourceIssue: isSourceAssociation(state.sourceAssociation)
              ? state.sourceAssociation
              : undefined,
            pullRequest: state.publication?.pullRequest,
          });
        } catch (error) {
          discussion = [];
          state.events ??= [];
          state.events.push({
            type: "discussion-read-failed",
            error: errorMessageText(error),
            at: new Date().toISOString(),
          });
        }
      }
      if (!phaseRunner.reportsReadiness) await acceptOnce();
      const rawResult = await phaseRunner.run(name, {
        observation: phaseObservation(name, historyEntry.attempt),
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
        pullRequest:
          name === "review"
            ? reviewPullRequest(state, task, closesOf(publication))
            : state.publication?.pullRequest,
        coordinatorIdentity: state.coordinatorIdentity,
        correctionCycles: state.correctionCycles,
        phaseAttempt: historyEntry.attempt,
        checkAttempt:
          name === "checks" ? state.checkAttempts.length + 1 : undefined,
        captureEvidence: async (evidence: {
          resolvedModel?: unknown;
          modelCommands?: ModelCommandsRecord;
          standardsReview?: true;
          browserValidation?: {
            status?: string;
            screenshots?: { name: string; path: string }[];
            unmetNote?: string;
          };
        }) => {
          // The final review publishes the screenshots the host retained for this review attempt.
          if (name === "review" && evidence.browserValidation?.screenshots)
            state.reviewScreenshots =
              evidence.browserValidation.screenshots.map(
                ({ name: file, path }) => ({
                  name: file,
                  path: resolve(stateDirectory, path),
                }),
              );
          // And opens its comment with the runner's note that required screenshots are missing.
          if (name === "review" && evidence.browserValidation?.unmetNote)
            state.unmetVisualEvidenceNote =
              evidence.browserValidation.unmetNote;
          if (evidence.resolvedModel)
            (historyEntry.modelObservations ??= []).push(
              evidence.resolvedModel,
            );
          if (evidence.modelCommands)
            historyEntry.modelCommands = upsertSession(
              historyEntry.modelCommands ?? [],
              evidence.standardsReview
                ? { ...evidence.modelCommands, standardsReview: true }
                : evidence.modelCommands,
            );
          const evidenceRef = await writePhaseEvidence(
            stateDirectory,
            task.id,
            name,
            historyEntry.attempt,
            evidence,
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
        recordContinuation: async (continuation: { resumed?: boolean }) => {
          historyEntry.continuation = continuation;
          await persist(statePath, state);
        },
        // The model was resumed once more for a failure it could fix in-session (PR text, an unfixed invalid result).
        recordCorrectionTurn: async (correctionTurn: unknown) => {
          historyEntry.correctionTurn = correctionTurn;
          await persist(statePath, state);
        },
        requirePullRequestText: Boolean(publication),
        ...(name === "review"
          ? {
              recordReviewDiscard: async (discarded: {
                commits: string[];
                files: string[];
                after: string;
              }) => {
                state.events.push({
                  type: "review-changes-discarded",
                  ...discarded,
                  at: new Date().toISOString(),
                });
                await persist(statePath, state);
              },
            }
          : {}),
        ...(name === "review" && !prReview
          ? {
              recordStandardsReview: async (record: StandardsReviewRecord) => {
                state.standardsReview = record;
                await persist(statePath, state);
              },
            }
          : {}),
        ...(prReview
          ? {
              prReview: true,
              ...(checkFixes
                ? {
                    checkFixes: fixChecking.inReview(historyEntry),
                    recordFixChecks: fixChecking.record,
                  }
                : {}),
              deadlineAt: options.deadlineAt,
              // The list is saved before the fix turn runs, so a fix turn that fails never loses it.
              recordReviewList: async (
                list: ReviewFindingSet & { details?: string },
              ) => {
                recordReviewNarrative({ details: list.details }, list);
                await persist(statePath, state);
              },
            }
          : {}),
        recordSourceGitNotes,
        recordSandboxHooks,
        recordSandcastleIgnore,
        recordWorkspace,
        ...(state.runRepository
          ? { runRepository: state.runRepository, recordTaskWorkspace }
          : {}),
        signal,
        ...context,
        ...(name === "review" && !prReview
          ? {
              correctionAddendum: auditPromptOf,
              extraCorrection: auditCorrection(
                (context as { extraCorrection?: ExtraCorrection })
                  .extraCorrection,
              ),
            }
          : {}),
      });
      historyEntry.submittedResult = structuredClone(rawResult);
      // Each family is normalized under its own phase name, so the history, the review narrative and the check
      // attempt below read the family's result without a cast.
      let result: PhaseResult;
      let review: ReviewResult | undefined;
      let checks: ChecksResult | undefined;
      switch (name) {
        case "implementation":
        case "correction":
          result = normalizeResult(name, rawResult, {
            requirePullRequest: Boolean(publication),
          });
          break;
        case "review":
          result = review = normalizeResult(name, rawResult);
          break;
        case "checks":
          result = checks = normalizeResult(name, rawResult);
          break;
        default: {
          const unhandled: never = name;
          throw new Error(`Unknown task phase: ${String(unhandled)}`);
        }
      }

      historyEntry.status = "completed";
      historyEntry.result = result;
      historyEntry.completedAt = new Date().toISOString();
      // The review the run goes on with is the assessed one: the hold decision reads the criteria the coordinator
      // proved or downgraded, never the reviewer's own. The history keeps the review as the reviewer returned it.
      let assessedReview: PhaseResult | undefined;
      if (review) {
        const assessed =
          review.result === "reviewed" && review.prReview
            ? review
            : review.result === "reviewed"
              ? assessReview(review, {
                  commands: reviewSessionCommands(historyEntry.modelCommands),
                  diffTestFiles: reviewDiffTestFiles(review.head),
                  movedTestFiles: reviewMovedTestFiles(review.head),
                  pullRequestBody: reviewBody(),
                })
              : undefined;
        recordReviewNarrative(
          review,
          assessed,
          historyEntry.correctionTurn ? 1 : 0,
        );
        if (assessed && review.result === "reviewed")
          assessedReview = review.prReview
            ? review
            : { ...review, criteria: [...(assessed.criteria ?? [])] };
        // The files the fix commits changed: a finding on one of them is no longer on the line it names, so it is not
        // posted inline.
        if (
          review.result === "reviewed" &&
          review.prReview &&
          review.head &&
          review.head !== (context.head ?? state.currentHead)
        ) {
          const range = reviewDiffRange(review.head);
          if (range)
            state.reviewFixedPaths = hostGit(
              range.repository,
              "diff",
              "--name-only",
              context.head ?? state.currentHead,
              review.head,
            )
              .split("\n")
              .filter(Boolean);
        }
      }
      if (checks) {
        state.checkAttempts.push({
          attempt: state.checkAttempts.length + 1,
          head: context.head ?? state.currentHead,
          result: checks.result,
          findings: checks.findings ?? [],
          diagnostics: checks.diagnostics ?? [],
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
      return assessedReview ?? result;
      // oxlint-disable-next-line typescript/no-explicit-any -- the handler probes the thrown value with `?.` and no check narrows it, until #371
    } catch (error: any) {
      const evidenceRef = await writePhaseEvidence(
        stateDirectory,
        task.id,
        name,
        historyEntry.attempt,
        { error },
      );
      historyEntry.evidence ??= [];
      historyEntry.evidence.push(evidenceRef);
      const invalidResult = isInvalidResultEnd(error);
      historyEntry.status = invalidResult ? "invalid-result" : "failed";
      historyEntry.error = errorMessageText(error);
      if (invalidResult) {
        // The raw text is evidence only: the coordinator acts on nothing in it.
        // The commits the sandbox recorded for the phase, from git: kept beside `modelWork.head`.
        historyEntry.commits = error.commits;
        historyEntry.invalidResult = {
          kind: error.kind,
          error: error.resultError,
          blocks: error.blocks,
          turns: error.turns.map(
            // oxlint-disable-next-line typescript/no-explicit-any -- a runner's turn record that no check narrows, until #371
            ({ kind, error: caughtError, blocks, evidence }: any) => ({
              kind,
              error: caughtError,
              blocks,
              ...(evidence ? { evidence: evidence.path } : {}),
            }),
          ),
        };
      }
      // Keep the model work the runner recovered from the failed phase.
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
        } else if (name === "review" && (!invalidResult || prReview)) {
          const { summary, details } = error.modelWork;
          if (typeof summary === "string" || typeof details === "string")
            recordReviewNarrative({
              summary: typeof summary === "string" ? summary : undefined,
              details: typeof details === "string" ? details : undefined,
            });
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
          historyEntry.continuation?.resumed === true ? "observed" : "unknown",
      });
      throw error;
    }
  }

  return { phase, recordSourceGitNotes, recordRunRepository };
}
