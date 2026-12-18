// The guarded region of an agent phase: the first model turn, the one resumed turn when its result was unreadable, the
// acceptance of the result and the failure handling, inside the source git guard. Private to `sandcastle-runner.ts`.
import { join } from "node:path";
import { codex } from "@ai-hero/sandcastle";
import {
  invalidResultPrompt,
  readAgentResult,
} from "../agent-result-reading.ts";
import { observeCodexTurn } from "../phase-observations.ts";
import {
  PR_REVIEW_LIST,
  confirmedOf,
  listedFindings,
  prReviewResult,
} from "../pr-review-result.ts";
import { prReviewFollowUp } from "../prompts.ts";
import { discardLeftBehind, runFixTurn } from "./pr-review-turns.ts";
import { writePrivate } from "../private-files.ts";
import { phaseResultSchema } from "../result-schema.ts";
import { factoryClaudeAgent } from "./claude-agent.ts";
import { cleanupAgentPhase } from "./agent-phase-cleanup.ts";
import {
  correctionFailure,
  correctionProblem,
  extraCorrectionProblem,
  withAddendum,
  type Correction,
} from "./correction-turn.ts";
import type { CorrectionAddendum, ExtraCorrection } from "../run-task-types.ts";
import {
  recordAgentTurnFailure,
  type Continuation,
  type FailureContext,
} from "./agent-phase-failure.ts";
import {
  agentTempEnvironment,
  type prepareAgentPhase,
} from "./agent-phase-preflight.ts";
import {
  captureTurnEvidence,
  invalidResultError,
  rawOutputEvidence,
  readFailure,
  resumeFailure,
  type Evidence,
  type ResultRead,
  type Turn,
} from "./turn-evidence.ts";

const PHASE_TIMEOUT_SECONDS = 600;
// The Codex schema file's name, in the agent's temporary directory: the one place the sandbox lets the model's process
// read what the coordinator writes for it (ADR 0004).
const RESULT_SCHEMA_FILE = "result-schema.json";
// The one follow-up a phase gets when the model's turn had no result. Sandcastle resumes the model's own session with
// it, so the model keeps its context; a second Sandcastle iteration would start fresh. The provider still holds the
// resumed turn to the result schema, so the follow-up only asks for the result, not for a format.
const CONTINUATION_PROMPT =
  "You ended without a result. Finish the task and give exactly one result as your final output, in its `report` member.";

// What a model turn returned: its output, the commits it made and, for a provider that can, how to resume it.
interface ModelTurn extends Turn {
  stdout: string;
  commits: unknown[];
  resume?: (
    prompt: string,
    options: { logging: unknown },
  ) => Promise<ModelTurn>;
}

// The phase context members the turns read; the coordinator passes more.
interface TurnsContext extends FailureContext {
  observation: unknown;
  signal?: AbortSignal;
  readyForFirstTurn?: () => Promise<void>;
  // Whether the run publishes, so the model's pull request text must be usable (a run that publishes nothing needs none).
  requirePullRequestText?: boolean;
  extraCorrection?: ExtraCorrection;
  correctionAddendum?: CorrectionAddendum;
  recordCorrectionTurn?: (record: unknown) => Promise<void>;
  prReview?: boolean;
  recordReviewList?: (list: unknown) => Promise<void>;
  recordReviewDiscard?: (discarded: {
    commits: string[];
    files: string[];
    after: "review" | "fix";
  }) => Promise<void>;
  recordSourceGitNotes: (notes: unknown) => void;
}

// The runner members the turns read, with those of the cleanup and the evidence functions it calls.
type TurnsRunner = Parameters<typeof cleanupAgentPhase>[0] &
  Parameters<typeof captureTurnEvidence>[0] &
  Parameters<typeof invalidResultError>[0] & {
    sandbox: { run: (options: unknown) => Promise<ModelTurn> } | undefined;
    model: string;
    codexSessionStorage: unknown;
    nativeExecutionStarted: boolean;
    sourceGitGuard: () => Promise<{
      around: <T>(
        work: () => Promise<T>,
        options: { onInformational: (lines: string[]) => unknown },
      ) => Promise<T>;
    }>;
    readClaudeToken: () => Promise<string | undefined>;
    exec: (command: string) => Promise<{ stdout: string }>;
    createAgentTempDirectory: () => Promise<string>;
    probeAgentSandbox: (tempDirectory: string) => Promise<void>;
  };

// `observeCodexTurn` is untyped JavaScript, so its parameters are `any` and it returns `any`.
type ObserveTurn = (
  observe: unknown,
  sequence: number,
  work: () => Promise<unknown>,
  findSession: unknown,
) => Promise<ModelTurn>;

// Whether the model's process has ended, from Sandcastle's `AgentError` (its `AgentIdleTimeoutError` and anything else
// leave that open: a timed-out process may still be writing to the branch).
const modelExited = (error: unknown) =>
  error instanceof Error && error.name === "AgentError";

// Whether the branch head and working tree read the same as `before`; false when either could not be read.
async function branchUnchanged(
  runner: TurnsRunner,
  before: [string, string] | undefined,
): Promise<boolean> {
  if (!before) return false;
  try {
    const [head, status] = await Promise.all([
      runner.readHead(),
      runner.readWorkingTreeStatus(),
    ]);
    return head === before[0] && status === before[1];
  } catch {
    return false;
  }
}

// The guarded region of `runAgentPhase`. The runner is read where each member is used, because the browser review
// runner puts its review sandbox in `sandbox` and routes the git reads through its own `exec`.
export async function runAgentTurns(
  runner: TurnsRunner,
  {
    phase,
    context,
    beforeHead,
    built,
    boundary,
    logPath,
    continuationLogPath,
    correctionLogPath,
    preflightPath,
    modelLogging,
    invocationFailure,
  }: Omit<Awaited<ReturnType<typeof prepareAgentPhase>>, "boundary"> & {
    phase: string;
    context: TurnsContext;
    boundary: Record<string, unknown>;
  },
) {
  let result!: ModelTurn;
  // The latest model turn and what its output held, read once per turn. Kept even when the guard then rejects the
  // phase and `result` is never assigned.
  let turn!: ModelTurn;
  let read!: ResultRead;
  let accepted = false;
  // The model's parsed result, once the phase has accepted the final turn's output.
  let output: unknown;
  // Set when the first turn had no readable result and the model was resumed once (see CONTINUATION_PROMPT).
  let continuation: Continuation | undefined;
  // Set when the phase also spent its correction turn, after the Continuation if there was one (`correction-turn.ts`).
  let correction: Correction | undefined;
  // Set when an extra correction's reply could not be used: the read of the result it was asked about, which stands.
  let kept: ResultRead | undefined;
  // The final turn's evidence record, once captured.
  let finalEvidence: Evidence | undefined;
  let agentTempDirectory: string | undefined;
  // An architecture-review turn's result is held to that prompt's members too.
  const shape = { architectureReview: built.architectureReview };
  // A pull request review (ADR 0019): prose with no result schema, then resumed turns read as `<factory-result>` blocks.
  const prReview = context.prReview === true && phase === "review";
  // What the provider holds the model's final result to; see `result-schema.ts`.
  const resultSchema = prReview ? undefined : phaseResultSchema(phase);
  // What a read is checked against: the phase, or a pull request review's list or fix reply.
  let readPhase = phase;
  // The first turn's prose, and the result built from it, the list and the fix turn.
  let prose = "";
  let prReviewOutput: unknown;
  // The number of the model turn about to run, for the observation.
  let turnCount = 1;
  // Codex reads its schema from a file, written once for both turns; Claude takes it inline.
  let codexSchemaPath: string | undefined;
  // The correction turn: when the turn just read has a failure the coordinator cannot normalize (PR text breaking a
  // rule, or a result still invalid after the Continuation), or else when `context.extraCorrection` asks for it, the
  // model's session is resumed once more. Its own budget: a phase that spent the Continuation still gets it. What stays
  // wrong after it is reported as before, except that an extra correction whose reply is unusable, or whose turn fails
  // (unless the run was stopped, or the turn left a commit or a working tree change), leaves the earlier result.
  const correctTurn = async (latest: ModelTurn): Promise<ModelTurn> => {
    // Checked first: the hook's caller may record that the turn was spent, so it is only asked when there is one.
    if (typeof latest.resume !== "function") return latest;
    const required = context.requirePullRequestText === true;
    const problem =
      correctionProblem(readPhase, read, {
        required,
        committed: latest.commits.length > 0,
      }) ??
      (await extraCorrectionProblem(
        read,
        prReview ? undefined : context.extraCorrection,
      ));
    if (problem?.kind === "pr-text")
      problem.prompt = await withAddendum(
        problem.prompt,
        read,
        context.correctionAddendum,
      );
    if (!problem) return latest;
    const priorRead = read;
    const priorEvidence = await captureTurnEvidence(
      runner,
      latest,
      built,
      context,
      priorRead,
    );
    correction = {
      kind: problem.kind,
      reason: problem.reason,
      priorRead,
      priorEvidence,
      resumed: false,
    };
    await context.recordCorrectionTurn?.({
      kind: problem.kind,
      reason: problem.reason,
      evidence: [priorEvidence?.path],
    });
    // The correction is the phase's last turn: after the first turn and, when it ran, the Continuation.
    turnCount += 1;
    const turnNumber = turnCount;
    // What the branch looks like before the turn, to tell afterwards whether a failed extra turn left anything behind.
    // Unreadable means unchecked, and an unchecked failure is not forgiven.
    const before =
      problem.kind === "extra"
        ? await Promise.all([
            runner.readHead(),
            runner.readWorkingTreeStatus(),
          ]).catch(() => undefined)
        : undefined;
    let corrected;
    let exited = false;
    try {
      corrected = await (observeCodexTurn as ObserveTurn)(
        context.observation,
        turnNumber,
        () =>
          latest.resume!(problem.prompt, {
            logging: modelLogging(
              correctionLogPath.replace(/\.log$/, ".raw.log"),
            ),
          }).catch((error: unknown) => {
            // Read here: `invocationFailure` replaces the error with fixed text.
            exited = modelExited(error);
            return invocationFailure(error);
          }),
        runner.findCodexSession,
      );
    } catch (error) {
      if (context.signal?.aborted) throw error;
      const harmless =
        problem.kind === "extra" &&
        exited &&
        (await branchUnchanged(runner, before));
      // The deadline can pass while the branch is read.
      if (context.signal?.aborted) throw context.signal.reason ?? error;
      if (harmless) {
        kept = priorRead;
        // Fixed text only: nothing from the raw error is saved.
        correction.reason = `${problem.reason}; the follow-up turn failed, so the earlier result stands`;
        problem.onUnusableReply?.();
        return latest;
      }
      throw correctionFailure(error, problem, priorEvidence);
    }
    turn = corrected;
    read = readAgentResult(corrected.stdout, readPhase, shape) as ResultRead;
    correction.resumed = true;
    const commits = [...latest.commits, ...corrected.commits];
    // The extra correction only asked more of a usable result, so a reply that cannot be used costs nothing.
    if (
      problem.kind === "extra" &&
      (read.kind !== "valid" ||
        correctionProblem(readPhase, read, {
          required,
          committed: commits.length > 0,
        }))
    ) {
      kept = priorRead;
      correction.reason = `${problem.reason}; its reply could not be used, so the earlier result stands`;
      problem.onUnusableReply?.();
    }
    return { ...corrected, commits };
  };
  const extraLogPath = (name: string) =>
    correctionLogPath.replace(/\.log$/, `-${name}.log`);
  // A pull request review's later turns (ADR 0019): an optional screenshot follow-up, the list (with the one correction
  // turn) and, for a confirmed finding, the fix turn. Whatever the first two leave is discarded; the list is handed over
  // to be saved before the fix turn runs.
  const prReviewTurns = async (first: ModelTurn): Promise<ModelTurn> => {
    prose = first.stdout.trim();
    // Its list would be empty too, and read as a review that found nothing.
    if (!prose) throw new Error("The pull request review wrote no review");
    const resumeFrom = (from: ModelTurn, prompt: string, file: string) =>
      (observeCodexTurn as ObserveTurn)(
        context.observation,
        (turnCount += 1),
        () =>
          from.resume!(prompt, {
            logging: modelLogging(file.replace(/\.log$/, ".raw.log")),
          }).catch(invocationFailure),
        runner.findCodexSession,
      );
    if (typeof first.resume !== "function")
      throw new Error(
        "The review's session cannot be resumed, so its findings cannot be listed",
      );
    let latest = first;
    const extra = await context.extraCorrection?.({ result: "reviewed" });
    if (extra) {
      try {
        latest = await resumeFrom(
          latest,
          extra.capturePrompt ?? extra.prompt,
          extraLogPath("screenshots"),
        );
      } catch (error) {
        if (context.signal?.aborted) throw error;
        extra.onUnusableReply?.();
      }
    }
    const firstRead = {
      kind: "prose",
      error:
        "the review is prose, and its findings are listed in a second turn",
      blocks: [],
    } as ResultRead;
    const firstEvidence = await captureTurnEvidence(
      runner,
      first,
      built,
      context,
      firstRead,
    );
    continuation = {
      kind: firstRead.kind,
      reason: firstRead.error,
      firstRead,
      firstEvidence,
      resumed: false,
    };
    await context.recordContinuation?.({
      kind: continuation.kind,
      reason: continuation.reason,
      evidence: [firstEvidence?.path],
    });
    let listed: ModelTurn;
    try {
      listed = await resumeFrom(
        latest,
        await prReviewFollowUp("pr-review-list"),
        continuationLogPath,
      );
    } catch (error) {
      if (context.signal?.aborted) throw error;
      throw resumeFailure(error, firstRead, firstEvidence);
    }
    turn = listed;
    readPhase = PR_REVIEW_LIST;
    read = readAgentResult(listed.stdout, readPhase, shape) as ResultRead;
    continuation.resumed = true;
    latest = await correctTurn({
      ...listed,
      commits: [...first.commits, ...listed.commits],
    });
    const early = await discardLeftBehind(runner, beforeHead);
    if (early) {
      await context.recordReviewDiscard?.({ ...early, after: "review" });
      latest = { ...latest, commits: [] };
    }
    // An unreadable list is the tail's failure, which keeps the prose.
    if (read.kind !== "valid") return latest;
    const list = read.output as Record<string, unknown>;
    if (list.result === "blocked") {
      prReviewOutput = {
        result: "blocked",
        blocker: list.blocker,
        details: prose,
      };
      return latest;
    }
    const findings = listedFindings(list);
    const confirmed = confirmedOf(findings);
    if (confirmed.length === 0) {
      prReviewOutput = prReviewResult({ prose, findings });
      return latest;
    }
    await context.recordReviewList?.(prReviewResult({ prose, findings }));
    const fix = await runFixTurn(runner, {
      from: latest,
      findings,
      confirmed,
      beforeHead,
      signal: context.signal,
      shape,
      send: async (prompt) => {
        const fixed = await (observeCodexTurn as ObserveTurn)(
          context.observation,
          (turnCount += 1),
          () =>
            latest.resume!(prompt, {
              logging: modelLogging(
                extraLogPath("fix").replace(/\.log$/, ".raw.log"),
              ),
            }).catch(invocationFailure),
          runner.findCodexSession,
        );
        turn = fixed;
        return fixed;
      },
      recordDiscard: (discarded) =>
        context.recordReviewDiscard?.({ ...discarded, after: "fix" }),
    });
    prReviewOutput = prReviewResult({ prose, findings, fix });
    return latest;
  };
  try {
    agentTempDirectory = await runner.createAgentTempDirectory();
    boundary.agentTempDirectory = agentTempDirectory;
    if (resultSchema && runner.modelSelection.provider !== "claude") {
      codexSchemaPath = join(agentTempDirectory, RESULT_SCHEMA_FILE);
      writePrivate(codexSchemaPath, JSON.stringify(resultSchema));
    }
    await runner.probeAgentSandbox(agentTempDirectory);
    boundary.modelInvoked = true;
    await context.readyForFirstTurn?.();
    await runner.diagnostics.write(
      preflightPath.split("/").at(-1)!,
      `${JSON.stringify(boundary, null, 2)}\n`,
    );
    const guard = await runner.sourceGitGuard();
    if (runner.nativeExecutionStarted) {
      writePrivate(logPath.replace(/\.log$/, ".raw.log"), "");
      writePrivate(continuationLogPath.replace(/\.log$/, ".raw.log"), "");
      writePrivate(correctionLogPath.replace(/\.log$/, ".raw.log"), "");
      if (prReview)
        for (const name of ["screenshots", "fix"])
          writePrivate(extraLogPath(name).replace(/\.log$/, ".raw.log"), "");
    }
    // A turn with no readable result gets one resumed turn inside the same guarded region, so the source git
    // guard, the sandbox (hooks included) and the agent's TMPDIR and env cover it exactly as the first.
    result = await guard.around(
      async () => {
        const first = (turn = await (observeCodexTurn as ObserveTurn)(
          context.observation,
          1,
          async () =>
            runner
              .sandbox!.run({
                name: `factory-${phase}`,
                // Sandcastle exports agent-provider env ahead of the agent command, overriding Seatbelt's default TMPDIR.
                agent:
                  runner.modelSelection.provider === "claude"
                    ? factoryClaudeAgent(
                        runner.model,
                        runner.claudeSessionStorage,
                        agentTempDirectory!,
                        (await runner.readClaudeToken())!,
                        resultSchema,
                        phase,
                      )
                    : codex(runner.model, {
                        captureSessions: true,
                        sessionStorage: runner.codexSessionStorage,
                        ...(codexSchemaPath
                          ? { extraArgs: ["--output-schema", codexSchemaPath] }
                          : {}),
                        ...(agentTempDirectory
                          ? { env: agentTempEnvironment(agentTempDirectory) }
                          : {}),
                      }),
                promptFile: built.promptFile,
                promptArgs: built.arguments,
                maxIterations: 1,
                // Per turn: a resumed turn gets the full limit again, so a phase can take about twice as long.
                idleTimeoutSeconds: PHASE_TIMEOUT_SECONDS,
                completionTimeoutSeconds: 15,
                signal: context.signal,
                logging: modelLogging(logPath.replace(/\.log$/, ".raw.log")),
              })
              .catch(invocationFailure),
          runner.findCodexSession,
        ));
        if (prReview) return await prReviewTurns(first);
        const firstRead = (read = readAgentResult(
          first.stdout,
          phase,
          shape,
        ) as ResultRead);
        if (firstRead.kind === "valid" || typeof first.resume !== "function")
          return await correctTurn(first);
        const firstEvidence = await captureTurnEvidence(
          runner,
          first,
          built,
          context,
          firstRead,
        );
        continuation = {
          kind: firstRead.kind,
          reason: firstRead.error,
          firstRead,
          firstEvidence,
          resumed: false,
        };
        await context.recordContinuation?.({
          kind: continuation.kind,
          reason: continuation.reason,
          evidence: [firstEvidence?.path],
        });
        let resumed;
        try {
          resumed = await (observeCodexTurn as ObserveTurn)(
            context.observation,
            (turnCount += 1),
            () =>
              first.resume!(
                firstRead.kind === "invalid"
                  ? invalidResultPrompt(firstRead)
                  : CONTINUATION_PROMPT,
                {
                  logging: modelLogging(
                    continuationLogPath.replace(/\.log$/, ".raw.log"),
                  ),
                },
              ).catch(invocationFailure),
            runner.findCodexSession,
          );
        } catch (error) {
          // An abort ends the phase as it does in the first turn.
          if (context.signal?.aborted) throw error;
          throw resumeFailure(error, firstRead, firstEvidence);
        }
        turn = resumed;
        read = readAgentResult(resumed.stdout, phase, shape) as ResultRead;
        continuation.resumed = true;
        // Commits made in either turn are the phase's commits.
        return await correctTurn({
          ...resumed,
          commits: [...first.commits, ...resumed.commits],
        });
      },
      { onInformational: context.recordSourceGitNotes },
    );
    finalEvidence = await captureTurnEvidence(
      runner,
      turn,
      built,
      context,
      read,
    );
    // With a correction turn, the turn the Continuation resumed is the one the correction answered.
    if (continuation)
      await context.recordContinuation?.({
        kind: continuation.kind,
        reason: continuation.reason,
        evidence: [
          continuation.firstEvidence?.path,
          (correction ? correction.priorEvidence : finalEvidence)?.path,
        ],
      });
    if (correction)
      await context.recordCorrectionTurn?.({
        kind: correction.kind,
        reason: correction.reason,
        evidence: [correction.priorEvidence?.path, finalEvidence?.path],
      });
    // Checked here so an unreadable result is a failure of the guarded region: it keeps the model's commit and
    // names the evidence file that holds the raw output (each turn's, after a continuation).
    const standing = kept ?? read;
    if (standing.kind !== "valid") {
      const evidence = rawOutputEvidence(
        continuation?.firstEvidence ?? correction?.priorEvidence,
        finalEvidence,
      );
      // A block that is present but unusable ends as the typed outcome; a missing one stays a plain failure.
      if (standing.kind === "invalid")
        throw await invalidResultError(runner, {
          phase,
          read: standing,
          finalEvidence,
          earlier: [
            ...(continuation?.resumed
              ? [
                  {
                    read: continuation.firstRead,
                    evidence: continuation.firstEvidence,
                  },
                ]
              : []),
            ...(correction?.resumed
              ? [
                  {
                    read: correction.priorRead,
                    evidence: correction.priorEvidence,
                  },
                ]
              : []),
          ],
          commits: result.commits,
          beforeHead,
          message: readFailure(standing, evidence).message,
        });
      throw readFailure(standing, evidence);
    }
    output = prReview ? prReviewOutput : standing.output;
    accepted = true;
  } catch (error) {
    await recordAgentTurnFailure(runner, {
      error,
      boundary,
      phase,
      beforeHead,
      built,
      context,
      result,
      turn,
      read,
      continuation,
      correction,
      // The first turn's prose is kept for a review whose list could not be used.
      output:
        kept?.output ?? output ?? (prose ? { details: prose } : undefined),
      finalEvidence,
    });
    throw error;
  } finally {
    await cleanupAgentPhase(runner, {
      agentTempDirectory,
      boundary,
      preflightPath,
      logPath,
      continuationLogPath,
      correctionLogPath,
      continuation,
      correction,
      read,
      accepted,
    });
  }
  return { result, output };
}
