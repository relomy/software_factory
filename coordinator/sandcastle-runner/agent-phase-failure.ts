// What an agent phase keeps when it fails inside the guarded region: the source git changes the guard saw, the model's
// work so far and the evidence for the turn the phase ended in. Private to `coordinator/sandcastle-runner.ts`.
import { unavailableModelCommands } from "../model-commands.ts";
import { attachModelWork } from "../phase-outcome.ts";
import { unavailablePromptEvidence } from "../prompts.ts";
import type { Correction } from "./correction-turn.ts";
import {
  captureLastTurnEvidence,
  type Evidence,
  type ResultRead,
  type Turn,
} from "./turn-evidence.ts";

// Set when the first turn had no readable result and the model was resumed once.
export interface Continuation {
  kind: string;
  reason: string;
  firstRead: ResultRead;
  firstEvidence: Evidence | undefined;
  resumed: boolean;
}

// The phase context members the failure handling reads; the coordinator passes more.
export interface FailureContext {
  recordContinuation?: (record: unknown) => Promise<void>;
  recordCorrectionTurn?: (record: unknown) => Promise<void>;
  captureEvidence?: (evidence: unknown) => Promise<Evidence | undefined>;
}

// The runner members the failure handling reads; the runner class satisfies this structurally.
type FailureRunner = Parameters<typeof captureLastTurnEvidence>[0] & {
  readHead: () => Promise<string>;
};

// What the source git guard puts on the error that rejects a phase.
interface GuardedError {
  sourceGitChanges?: unknown;
}

// The locals of `runAgentPhase` the `catch` reads, as they stand when the phase failed. `output` and `finalEvidence`
// are filled in here when the phase ended before they were set.
interface FailureState {
  error: unknown;
  boundary: Record<string, unknown>;
  phase: string;
  beforeHead: string;
  built: unknown;
  context: FailureContext;
  result: Turn | undefined;
  turn: Turn | undefined;
  read: ResultRead | undefined;
  continuation: Continuation | undefined;
  correction: Correction | undefined;
  output: unknown;
  finalEvidence: Evidence | undefined;
}

// The `catch` of `runAgentPhase`, before it rethrows. The git reads go through the runner, because the browser review
// runner routes them through its own `exec`.
export async function recordAgentTurnFailure(
  runner: FailureRunner,
  state: FailureState,
) {
  let {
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
    output,
    finalEvidence,
  } = state;
  if ((error as GuardedError | undefined)?.sourceGitChanges)
    boundary.sourceGitChanges = (error as GuardedError).sourceGitChanges;
  if (boundary.modelInvoked) {
    // The guard can reject the phase before its result was accepted; the account is still worth keeping.
    output ??= read?.output;
    await attachModelWork(error, phase, output, beforeHead, {
      readHead: () => runner.readHead(),
    });
    if (correction) {
      // The correction turn is the last one: its evidence is the turn if it returned, else a marker. The turn the
      // Continuation resumed, if any, is the one it answered.
      finalEvidence ??= await captureLastTurnEvidence(
        runner,
        correction.resumed ? turn : undefined,
        built,
        context,
        read,
      );
      await context.recordCorrectionTurn?.({
        kind: correction.kind,
        reason: correction.reason,
        evidence: [correction.priorEvidence?.path, finalEvidence?.path],
      });
      if (continuation)
        await context.recordContinuation?.({
          kind: continuation.kind,
          reason: continuation.reason,
          evidence: [
            continuation.firstEvidence?.path,
            correction.priorEvidence?.path,
          ],
        });
    } else if (continuation) {
      // The phase ended inside or after the resumed turn: its evidence is the turn if it returned, else a marker.
      finalEvidence ??= await captureLastTurnEvidence(
        runner,
        continuation.resumed ? turn : undefined,
        built,
        context,
        read,
      );
      await context.recordContinuation?.({
        kind: continuation.kind,
        reason: continuation.reason,
        evidence: [continuation.firstEvidence?.path, finalEvidence?.path],
      });
    } else if (!result) {
      await context.captureEvidence?.({
        promptEvidence: unavailablePromptEvidence(
          "the attempt ended abruptly before native prompt evidence could be retained",
        ),
        // A turn that returned had its session read, so a later turn that did not return (a review's check turn,
        // which no Continuation or correction covers) put tokens into that file the saved record lacks.
        ...(turn ? { modelCommands: unavailableModelCommands() } : {}),
      });
    }
  }
}
