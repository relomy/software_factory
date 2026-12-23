// The guarded region of an agent phase: the first model turn, the one resumed turn when its result was unreadable, the
// acceptance of the result and the failure handling, inside the source git guard. Private to `sandcastle-runner.ts`.
import { join } from "node:path";
import {
  invalidResultPrompt,
  readAgentResult,
} from "../agent-result-reading.ts";
import { observeCodexTurn } from "../phase-observations.ts";
import { PR_REVIEW_LIST } from "../pr-review-result.ts";
import { prReviewFollowUp } from "../prompts.ts";
import { runStandardsReview } from "./standards-review-turn.ts";
import {
  findingsPrompt,
  fixArguments,
  runCheckTurn,
} from "./implement-review-turns.ts";
import { discardLeftBehind } from "./pr-review-turns.ts";
import { settleAndFix } from "./review-findings-turns.ts";
import type { StandardsReviewRecord } from "../standards-review-comment.ts";
import { writePrivate } from "../private-files.ts";
import { phaseResultSchema } from "../result-schema.ts";
import { reviewSessions, type ReviewRunTurn } from "./review-session.ts";
import { phaseAgent } from "./phase-agent.ts";
import { finalMessageRecorder } from "./final-message.ts";
import { cleanupAgentPhase } from "./agent-phase-cleanup.ts";
import {
  branchUnchanged,
  CONTINUATION_PROMPT,
  correctionFailure,
  correctionProblem,
  extraCorrectionProblem,
  modelExited,
  type Correction,
} from "./correction-turn.ts";
import type { ExtraCorrection, PhaseContext } from "../run-task-types.ts";
import {
  recordAgentTurnFailure,
  type Continuation,
  type FailureContext,
} from "./agent-phase-failure.ts";
import { type prepareAgentPhase } from "./agent-phase-preflight.ts";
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
interface TurnsContext
  extends
    FailureContext,
    Pick<
      PhaseContext,
      | "checkFixes"
      | "recordFixChecks"
      | "deadlineAt"
      | "recordReviewDiscard"
      | "visualRecheck"
    > {
  observation: unknown;
  signal?: AbortSignal;
  readyForFirstTurn?: () => Promise<void>;
  // Whether the run publishes, so the model's pull request text must be usable.
  requirePullRequestText?: boolean;
  extraCorrection?: ExtraCorrection;
  recordCorrectionTurn?: (record: unknown) => Promise<void>;
  prReview?: boolean;
  recordReviewList?: (list: unknown) => Promise<void>;
  // The standards review session's outcome (ADR 0020): its verdict and final message, or `ran: false`.
  recordStandardsReview?: (record: StandardsReviewRecord) => Promise<void>;
  recordSourceGitNotes: (notes: unknown) => void;
}

// The runner members the turns read, with those of the cleanup and the evidence functions it calls.
type TurnsRunner = Parameters<typeof cleanupAgentPhase>[0] &
  Parameters<typeof captureTurnEvidence>[0] &
  Parameters<typeof invalidResultError>[0] & {
    sandbox: { run: (options: unknown) => Promise<ModelTurn> } | undefined;
    model: string;
    checks: readonly string[];
    codexSessionStorage: unknown;
    nativeExecutionStarted: boolean;
    sourceGitGuard: () => Promise<{
      around: <T>(
        work: () => Promise<T>,
        options: { onInformational: (lines: string[]) => unknown },
      ) => Promise<T>;
    }>;
    readClaudeToken: () => Promise<string | undefined>;
    readStandards: () => Promise<string>;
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
  // The latest model turn and what its output held, kept even when the guard then rejects the phase.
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
  // The final turn's evidence record (a review's: its list turn's).
  let finalEvidence: Evidence | undefined;
  let agentTempDirectory: string | undefined;
  const shape = { architectureReview: built.architectureReview };
  // A pull request review (ADR 0019): prose, then turns that resume its session with their own result schema.
  const prReview = context.prReview === true && phase === "review";
  // The implement run's review (ADR 0021): the same turns, its own prompts, after a standards review (ADR 0020).
  const implementReview = phase === "review" && !prReview;
  const reviewTurns = prReview || implementReview;
  const resultSchema = reviewTurns ? undefined : phaseResultSchema(phase);
  const standardsLogPath = logPath.replace(/\.log$/, "-standards.log");
  // What a read is checked against: the phase, or a pull request review's list or fix reply.
  let readPhase = phase;
  // The first turn's prose, and the result built from it.
  let prose = "";
  let prReviewOutput: unknown;
  const finalMessages = finalMessageRecorder();
  // The number of the model turn about to run; the standards session, when there is one, is turn 1.
  let turnCount = implementReview ? 2 : 1;
  // Codex reads its schema from a file; Claude takes it inline.
  let codexSchemaPath: string | undefined;
  // `review-session.ts`: a pull request review's later turns resume its session with their own schema.
  const sessions = reviewSessions<ModelTurn>({
    prReview,
    phase,
    runner,
    agent: async (schema, file) => agentFor(finalMessages, true, schema, file),
    idleTimeoutSeconds: PHASE_TIMEOUT_SECONDS,
    signal: context.signal,
    logging: (file) => modelLogging(file.replace(/\.log$/, ".raw.log")),
  });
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
        enforced: prReview,
      }) ??
      (await extraCorrectionProblem(
        read,
        reviewTurns ? undefined : context.extraCorrection,
      ));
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
          sessions
            .continueSession(
              latest,
              problem.prompt,
              correctionLogPath,
              prReview ? "list" : undefined,
            )
            .catch((error: unknown) => {
              // Read before `invocationFailure` replaces the error.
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
    // The extra correction only asked for more, so an unusable reply costs nothing.
    if (
      problem.kind === "extra" &&
      (read.kind !== "valid" ||
        correctionProblem(readPhase, read, {
          required,
          committed: commits.length > 0,
          enforced: prReview,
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
  // A review's later turns (ADR 0019, 0021): check (implement run), screenshots, list, settle (pull request), fix.
  const prReviewTurns = async (first: ModelTurn): Promise<ModelTurn> => {
    prose = finalMessages.of(first.stdout).trim();
    // An empty one would read as no findings.
    if (!prose) throw new Error("The review wrote no review");
    const resumeFrom = (
      from: ModelTurn,
      prompt: string,
      file: string,
      turnName?: ReviewRunTurn,
    ) =>
      (observeCodexTurn as ObserveTurn)(
        context.observation,
        (turnCount += 1),
        () =>
          sessions
            .continueSession(from, prompt, file, turnName)
            .catch(invocationFailure),
        runner.findCodexSession,
      );
    if (typeof first.resume !== "function")
      throw new Error(
        "The review's session cannot be resumed, so its findings cannot be listed",
      );
    let latest = first;
    const firstRead = {
      kind: "prose",
      error: "the review is prose, and its findings are listed in a later turn",
      blocks: [],
    } as ResultRead;
    let firstEvidence: Evidence | undefined;
    if (implementReview) {
      firstEvidence = await captureTurnEvidence(
        runner,
        first,
        built,
        context,
        firstRead,
      );
      const checked = await runCheckTurn({
        resume: (prompt) => resumeFrom(first, prompt, extraLogPath("check")),
        textOf: (checkTurn) => finalMessages.of(checkTurn.stdout),
        followUp: built.followUp,
        checks: runner.checks,
        signal: context.signal,
        firstRead,
        firstEvidence,
      });
      turn = checked.turn;
      latest = checked.turn;
      prose = `${prose}\n\n${checked.text}`;
    }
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
    firstEvidence ??= await captureTurnEvidence(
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
        implementReview
          ? await findingsPrompt(built.arguments.standardsReview)
          : await prReviewFollowUp("pr-review-list"),
        continuationLogPath,
        "list",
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
    finalEvidence = await captureTurnEvidence(
      runner,
      turn,
      built,
      context,
      read,
    );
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
    prReviewOutput = await settleAndFix(runner, {
      list,
      prose,
      latest,
      implement: implementReview ? fixArguments(built.followUp) : undefined,
      beforeHead,
      signal: context.signal,
      shape,
      context,
      capture: (t, r) =>
        captureTurnEvidence(runner, t as ModelTurn, built, context, r as never),
      resume: async (from, prompt, name) =>
        (turn = await resumeFrom(
          from,
          prompt,
          extraLogPath(name),
          name === "description" ? undefined : name,
        )),
    });
    return latest;
  };
  const agentFor = (
    recorder: ReturnType<typeof finalMessageRecorder>,
    recording: boolean,
    schema: typeof resultSchema,
    schemaPath: string | undefined,
  ) =>
    phaseAgent(runner, {
      phase,
      agentTempDirectory,
      recorder,
      recording,
      schema,
      schemaPath,
    });
  try {
    agentTempDirectory = await runner.createAgentTempDirectory();
    boundary.agentTempDirectory = agentTempDirectory;
    if (resultSchema && runner.modelSelection.provider !== "claude") {
      codexSchemaPath = join(agentTempDirectory, RESULT_SCHEMA_FILE);
      writePrivate(codexSchemaPath, JSON.stringify(resultSchema));
    }
    sessions.prepare(
      agentTempDirectory,
      runner.modelSelection.provider !== "claude",
    );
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
      if (implementReview)
        writePrivate(standardsLogPath.replace(/\.log$/, ".raw.log"), "");
      if (reviewTurns)
        for (const name of [
          "screenshots",
          "check",
          "settle",
          "fix",
          "repair",
          "description",
        ])
          writePrivate(extraLogPath(name).replace(/\.log$/, ".raw.log"), "");
    }
    // A turn with no readable result gets one resumed turn inside the same guarded region, so the source git
    // guard, the sandbox (hooks included) and the agent's TMPDIR and env cover it exactly as the first.
    result = await guard.around(
      async () => {
        if (implementReview)
          await runStandardsReview(runner, {
            context,
            built,
            beforeHead,
            logPath: standardsLogPath,
            modelLogging,
            invocationFailure,
            agent: (recorder) => agentFor(recorder, true, undefined, undefined),
          });
        const first = (turn = await (observeCodexTurn as ObserveTurn)(
          context.observation,
          implementReview ? 2 : 1,
          async () =>
            runner
              .sandbox!.run({
                name: `factory-${phase}`,
                // Sandcastle exports agent-provider env ahead of the agent command, overriding Seatbelt's default TMPDIR.
                agent: await agentFor(
                  finalMessages,
                  reviewTurns,
                  resultSchema,
                  codexSchemaPath,
                ),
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
        if (reviewTurns) return await prReviewTurns(first);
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
    finalEvidence ??= await captureTurnEvidence(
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
    output = reviewTurns ? prReviewOutput : standing.output;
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
