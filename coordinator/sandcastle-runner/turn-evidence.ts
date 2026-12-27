// How a model turn ends up as retained evidence, and how an unreadable result is reported: the failure errors for a
// turn whose result could not be read, the evidence for each turn, and the invalid-result outcome. It also runs each
// resumed turn, to mark the evidence of one that ends without returning. Private to `coordinator/sandcastle-runner.ts`.
import { findClaudeSessionOnHost } from "@ai-hero/sandcastle";
import {
  readModelCommands,
  unavailableModelCommands,
  type ModelCommandsRecord,
} from "../model-commands.ts";
import { resultReadEvidence } from "../agent-result-reading.ts";
import { InvalidResultError } from "../invalid-result-error.ts";
import {
  capturePromptEvidence,
  unavailablePromptEvidence,
} from "../prompts.ts";
import { observeResolvedModel } from "../resolved-model-observation.ts";
import { errorMessageText } from "../error-output.ts";

// The runner members each function reads; the runner class satisfies these structurally.
interface InvalidResultRunner {
  readHead: () => Promise<string>;
}

// What a model turn returned: the provider session ids its iterations ran under.
export interface Turn {
  iterations?: Array<{ sessionId?: string }>;
}

// What the coordinator read from a turn's output, and the evidence record kept for a turn.
export interface ResultRead {
  kind: string;
  error: string;
  blocks: string[];
  // Where the result was read from: the enforced `report` object, a `<factory-result>` block, or neither.
  source?: string;
  output?: unknown;
  cause?: unknown;
}

export interface Evidence {
  path?: string;
  absolutePath?: string;
}

export interface EvidenceContext {
  captureEvidence?: (evidence: unknown) => Promise<Evidence | undefined>;
}

const LOST_TURN = "the resumed turn ended before it returned a result";

interface TurnEvidenceRunner {
  modelSelection: { provider: string };
  claudeSessionStorage: { hostProjectsDir: string };
  findCodexSession: (id: string) => Promise<unknown>;
}

// The outcome for a result that was still invalid after the resume. The head is git's, claimed only when it
// moved off the phase's starting head; the commits are the ones the sandbox recorded. Nothing comes from the blocks.
export async function invalidResultError(
  runner: InvalidResultRunner,
  {
    phase,
    read,
    finalEvidence,
    earlier,
    commits,
    beforeHead,
    message,
  }: {
    phase: string;
    read: ResultRead;
    finalEvidence?: Evidence;
    // The turns before the last, oldest first: each read with the evidence kept for it.
    earlier: Array<{ read: ResultRead; evidence?: Evidence }>;
    commits: unknown;
    beforeHead: string;
    message: string;
  },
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
      ...earlier.map(({ read: earlierRead, evidence }) =>
        turn(earlierRead, evidence),
      ),
      turn(read, finalEvidence),
    ],
    head,
    commits,
    message,
  });
}

// Saves the marker for a turn with no returned run. It carries an unavailable session record too: the host's record of the
// session is short of that turn's tokens, so the phase must report its tokens as not reported.
const saveUnavailableTurn = (context: EvidenceContext) =>
  context.captureEvidence?.({
    promptEvidence: unavailablePromptEvidence(LOST_TURN),
    modelCommands: unavailableModelCommands(),
  });

// The evidence for the last turn of a failed phase: its returned run, or the unavailable marker when it has none.
export function captureLastTurnEvidence(
  runner: TurnEvidenceRunner,
  turn: Turn | undefined,
  built: unknown,
  context: EvidenceContext,
  read: ResultRead | undefined,
) {
  if (turn) return captureTurnEvidence(runner, turn, built, context, read);
  return saveUnavailableTurn(context);
}

/** Runs one resumed turn: `resume` with `turn`, its prompt and options. When it ends without returning, its session's
 * record is marked unavailable, so the phase's tokens are not reported even if the phase goes on without the turn. The
 * session file is not read again instead: Sandcastle updates the host's copy of a Claude session only when a turn
 * returns, so that copy still holds the earlier turns' usage alone, and the next resume starts from it. The mark is made
 * while the run's signal aborts, not after: an Explore run fixes its record right then. A mark that cannot be saved
 * never changes how the turn ends. */
export async function markLostTurn<T, Args extends unknown[]>(
  context: EvidenceContext & { signal?: AbortSignal },
  resume: (...turn: Args) => Promise<T>,
  ...turn: Args
): Promise<T> {
  let marked: Promise<void> | undefined;
  const save = async () => {
    try {
      await saveUnavailableTurn(context);
    } catch {
      // The turn's own error is the one to report.
    }
  };
  const mark = () => (marked ??= save());
  const onAbort = () => void mark();
  context.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await resume(...turn);
  } catch (error) {
    await mark();
    throw error;
  } finally {
    context.signal?.removeEventListener("abort", onAbort);
    await marked;
  }
}

// One model turn's returned run, retained as evidence together with the prompt evidence for its session and
// what the coordinator read from it (`read`: the kind, the exact error text and every block's raw text).
export async function captureTurnEvidence(
  runner: TurnEvidenceRunner,
  turn: Turn,
  built: unknown,
  context: EvidenceContext,
  read: ResultRead | undefined,
  extra: Record<string, unknown> = {},
) {
  const sessionId = turn.iterations?.find(
    (iteration) => iteration.sessionId,
  )?.sessionId;
  const provider =
    runner.modelSelection.provider === "claude" ? "claude" : "codex";
  const findSession =
    provider === "claude"
      ? (id: string) =>
          findClaudeSessionOnHost(
            id,
            runner.claudeSessionStorage.hostProjectsDir,
          )
      : runner.findCodexSession;
  const promptEvidence = await capturePromptEvidence({
    built: built as Parameters<typeof capturePromptEvidence>[0]["built"],
    sessionId,
    findSession,
  });
  const modelCommands = await readSessionCommands(
    provider,
    sessionId,
    findSession,
  );
  const resolvedModel = await observeResolvedModel(
    runner.modelSelection,
    turn,
    promptEvidence,
  );
  return context.captureEvidence?.({
    modelSelection: runner.modelSelection,
    resolvedModel,
    returnedState: "available",
    returned: turn,
    promptEvidence,
    modelCommands,
    ...(read ? { resultRead: resultReadEvidence(read) } : {}),
    ...extra,
  });
}

// The commands the model ran in the turn's native session. A session that cannot be found or read is an
// `unavailable` record, so the run comment does not show it as a turn without commands.
async function readSessionCommands(
  provider: "claude" | "codex",
  sessionId: string | undefined,
  findSession: (id: string) => Promise<unknown>,
): Promise<ModelCommandsRecord> {
  try {
    const found = sessionId
      ? ((await findSession(sessionId)) as { path?: string } | null)
      : null;
    if (found?.path) return await readModelCommands(provider, found.path);
  } catch {
    // Not found: the record below says so.
  }
  return unavailableModelCommands();
}

// The error for an unreadable result. `evidencePath` is where the raw output was retained; the message names it so
// the offending text can be read.
export function readFailure(
  { error, cause }: ResultRead,
  evidencePath?: string,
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
  firstEvidence?: Evidence,
) {
  const reason = errorMessageText(error);
  return new Error(
    `Resuming the model after a turn with no valid result failed: ${reason} (first turn raw output: ${firstEvidence?.absolutePath})`,
    { cause: readFailure(firstRead, firstEvidence?.absolutePath) },
  );
}

// Where the raw output was retained: the one turn's evidence file, or both turns' after a continuation.
export function rawOutputEvidence(
  firstEvidence?: Evidence,
  finalEvidence?: Evidence,
) {
  if (!firstEvidence) return finalEvidence?.absolutePath;
  return `${firstEvidence.absolutePath} (first turn), ${finalEvidence?.absolutePath} (resumed turn)`;
}
