// How a model turn ends up as retained evidence, and how an unreadable result is reported: the failure errors for a
// turn whose result block could not be read, the evidence for each turn, and the invalid-result outcome. Private to
// `coordinator/sandcastle-runner.mjs`.
import { findClaudeSessionOnHost } from "@ai-hero/sandcastle";
import { resultReadEvidence } from "../agent-result-reading.mjs";
import { InvalidResultError } from "../invalid-result-error.mjs";
import {
  capturePromptEvidence,
  unavailablePromptEvidence,
} from "../prompts.mjs";
import { observeResolvedModel } from "../resolved-model-observation.mjs";

// The runner members each function reads; the runner class satisfies these structurally.
interface InvalidResultRunner {
  readHead: () => Promise<string>;
}

// What a model turn returned: the provider session ids its iterations ran under.
interface Turn {
  iterations?: Array<{ sessionId?: string }>;
}

// What the coordinator read from a turn's output, and the evidence record kept for a turn.
interface ResultRead {
  kind: string;
  error: string;
  blocks: string[];
  cause?: unknown;
}

interface Evidence {
  absolutePath?: string;
}

interface EvidenceContext {
  captureEvidence?: (evidence: unknown) => unknown;
}

interface LastTurnRunner {
  captureTurnEvidence: (
    turn: Turn,
    built: unknown,
    context: EvidenceContext,
    read: ResultRead | undefined
  ) => Promise<unknown>;
}

interface TurnEvidenceRunner {
  modelSelection: { provider: string };
  claudeSessionStorage: { hostProjectsDir: string };
  findCodexSession: (id: string) => Promise<unknown>;
}

// The outcome for a result block that was still invalid after the resume. The head is git's, claimed only when it
// moved off the phase's starting head; the commits are the ones the sandbox recorded. Nothing comes from the blocks.
export async function invalidResultError(
  runner: InvalidResultRunner,
  {
    phase,
    read,
    finalEvidence,
    continuation,
    commits,
    beforeHead,
    message,
  }: {
    phase: string;
    read: ResultRead;
    finalEvidence?: Evidence;
    continuation?: {
      resumed?: boolean;
      firstRead: ResultRead;
      firstEvidence?: Evidence;
    };
    commits: unknown;
    beforeHead: string;
    message: string;
  }
) {
  const turn = (turnRead: ResultRead, evidence?: Evidence) => ({
    kind: turnRead.kind,
    error: turnRead.error,
    blocks: turnRead.blocks,
    ...(evidence ? { evidence } : {}),
  });
  let head;
  try {
    const afterHead = await runner.readHead();
    if (afterHead !== beforeHead) head = afterHead;
  } catch {
    // The worktree is unreadable; report no head.
  }
  return new InvalidResultError({
    phase,
    turns: [
      ...(continuation?.resumed
        ? [turn(continuation.firstRead, continuation.firstEvidence)]
        : []),
      turn(read, finalEvidence),
    ],
    head,
    commits,
    message,
  });
}

// The evidence for the last turn of a failed phase: its returned run, or the unavailable marker when it has none.
export function captureLastTurnEvidence(
  runner: LastTurnRunner,
  turn: Turn | undefined,
  built: unknown,
  context: EvidenceContext,
  read: ResultRead | undefined
) {
  if (turn) return runner.captureTurnEvidence(turn, built, context, read);
  return context.captureEvidence?.({
    promptEvidence: unavailablePromptEvidence(
      "the resumed turn ended before it returned a result"
    ),
  });
}

// One model turn's returned run, retained as evidence together with the prompt evidence for its session and
// what the coordinator read from it (`read`: the kind, the exact error text and every block's raw text).
export async function captureTurnEvidence(
  runner: TurnEvidenceRunner,
  turn: Turn,
  built: unknown,
  context: EvidenceContext,
  read: ResultRead | undefined
) {
  const sessionId = turn.iterations?.find(
    (iteration) => iteration.sessionId
  )?.sessionId;
  const promptEvidence = await capturePromptEvidence({
    built,
    sessionId,
    findSession:
      runner.modelSelection.provider === "claude"
        ? (id: string) =>
            findClaudeSessionOnHost(
              id,
              runner.claudeSessionStorage.hostProjectsDir
            )
        : runner.findCodexSession,
  });
  const resolvedModel = await observeResolvedModel(
    runner.modelSelection,
    turn,
    promptEvidence
  );
  return context.captureEvidence?.({
    modelSelection: runner.modelSelection,
    resolvedModel,
    returnedState: "available",
    returned: turn,
    promptEvidence,
    ...(read ? { resultRead: resultReadEvidence(read) } : {}),
  });
}

// The error for an unreadable result. `evidencePath` is where the raw output was retained; the message names it so
// the offending text can be read.
export function readFailure(
  { error, cause }: ResultRead,
  evidencePath?: string
) {
  const where = evidencePath ? ` (raw output: ${evidencePath})` : "";
  const problem = cause
    ? `agent result did not contain valid JSON: ${error}`
    : error;
  return new Error(`${problem}${where}`, cause ? { cause } : undefined);
}

// A resume that threw: the first turn's missing result stays as the cause, and the message names its raw output.
export function resumeFailure(
  error: unknown,
  firstRead: ResultRead,
  firstEvidence?: Evidence
) {
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(
    `Resuming the model after a turn with no valid result failed: ${reason} (first turn raw output: ${firstEvidence?.absolutePath})`,
    { cause: readFailure(firstRead, firstEvidence?.absolutePath) }
  );
}

// Where the raw output was retained: the one turn's evidence file, or both turns' after a continuation.
export function rawOutputEvidence(
  firstEvidence?: Evidence,
  finalEvidence?: Evidence
) {
  if (!firstEvidence) return finalEvidence?.absolutePath;
  return `${firstEvidence.absolutePath} (first turn), ${finalEvidence?.absolutePath} (resumed turn)`;
}
