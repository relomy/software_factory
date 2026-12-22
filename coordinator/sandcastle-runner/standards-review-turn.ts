// The standards review (ADR 0020): a read-only prose session of its own, before the implement run's review session.
// Whatever it leaves in the worktree is discarded and recorded. Its final message becomes the review's
// `standardsReview` argument; an error, a timeout or an empty answer leaves the review a notice instead and never
// fails the run. The run's own abort ends the phase. Private to `coordinator/sandcastle-runner/agent-turns.ts`.
import { observeCodexTurn } from "../phase-observations.ts";
import { NO_STANDARDS_REVIEW, buildStandardsReviewPrompt } from "../prompts.ts";
import type { StandardsReviewRecord } from "../standards-review-comment.ts";
import { redact } from "../redaction.ts";
import { finalMessageRecorder } from "./final-message.ts";
import { discardLeftBehind, type WorktreeRunner } from "./pr-review-turns.ts";
import { captureTurnEvidence, type EvidenceContext } from "./turn-evidence.ts";

type Recorder = ReturnType<typeof finalMessageRecorder>;

// The verdict the standards review ends with, or undefined when its lines name none. Words after it are allowed.
const standardsVerdict = (answer: string) =>
  [...answer.matchAll(/^\W*Standards:\s*(PASS|CHANGES REQUESTED)\b/gmu)].at(
    -1,
  )?.[1];

// The members of the phase's turns this reads; the agent phase passes more. `observeCodexTurn` is untyped JavaScript.
interface StandardsRunner extends WorktreeRunner {
  readStandards: () => Promise<string>;
  readClaudeToken: () => Promise<string | undefined>;
  modelSelection: { provider: string };
  sandbox:
    | { run: (options: unknown) => Promise<{ stdout: string }> }
    | undefined;
  findCodexSession: unknown;
}

export async function runStandardsReview(
  runner: StandardsRunner & Parameters<typeof captureTurnEvidence>[0],
  {
    context,
    built,
    beforeHead,
    logPath,
    modelLogging,
    invocationFailure,
    agent,
  }: {
    context: {
      observation: unknown;
      signal?: AbortSignal;
      screenshotsLater?: boolean;
      captureEvidence?: EvidenceContext["captureEvidence"];
      recordReviewDiscard?: (discarded: {
        commits: string[];
        files: string[];
        after: "standards";
      }) => Promise<void>;
      recordStandardsReview?: (record: StandardsReviewRecord) => Promise<void>;
    };
    // The review's prompt: its `standardsReview` argument is set here, for the findings turn. The base commit is read from
    // `followUp`, because the first prompt names only the arguments it uses and the issue alone is not one of them.
    built: {
      arguments: Record<string, string | null | undefined>;
      followUp?: Record<string, string | null | undefined>;
    };
    beforeHead: string;
    // The standards session's own log, named apart from the review's.
    logPath: string;
    modelLogging: (path: string) => unknown;
    invocationFailure: (error: unknown, label?: string) => Promise<unknown>;
    agent: (recorder: Recorder) => Promise<unknown>;
  },
) {
  const prompt = await buildStandardsReviewPrompt(
    built.followUp?.baseCommit ?? undefined,
    Boolean((await runner.readStandards()).trim()),
    context.screenshotsLater,
  );
  const recorder = finalMessageRecorder();
  let turn: { stdout: string } | undefined;
  let answer = "";
  try {
    turn = await (
      observeCodexTurn as (
        observe: unknown,
        sequence: number,
        work: () => Promise<{ stdout: string }>,
        findSession: unknown,
      ) => Promise<{ stdout: string }>
    )(
      context.observation,
      1,
      async () =>
        runner
          .sandbox!.run({
            name: "factory-standards-review",
            agent: await agent(recorder),
            promptFile: prompt.promptFile,
            promptArgs: prompt.arguments,
            maxIterations: 1,
            idleTimeoutSeconds: 600,
            completionTimeoutSeconds: 15,
            signal: context.signal,
            logging: modelLogging(logPath.replace(/\.log$/, ".raw.log")),
          })
          .catch(
            (error: unknown) =>
              invocationFailure(error, "review-standards") as never,
          ),
      runner.findCodexSession,
    );
    answer = recorder.of(turn.stdout).trim();
  } catch (error) {
    if (context.signal?.aborted) throw error;
  }
  const left = await discardLeftBehind(runner, beforeHead);
  if (left)
    await context.recordReviewDiscard?.({ ...left, after: "standards" });
  if (turn)
    await captureTurnEvidence(
      runner,
      turn as Parameters<typeof captureTurnEvidence>[1],
      prompt,
      context,
      { kind: "prose", error: "the standards review is prose", blocks: [] },
      { standardsReview: true },
    );
  built.arguments.standardsReview = answer || NO_STANDARDS_REVIEW;
  // The review's prompt keeps the answer as the model wrote it; the record is what the comment shows, so the session's
  // own token goes from it here, where the token is known.
  const token =
    runner.modelSelection.provider === "claude"
      ? await runner.readClaudeToken()
      : undefined;
  await context.recordStandardsReview?.(
    answer
      ? {
          ran: true,
          verdict: standardsVerdict(answer),
          text: redact(answer, token ? [token] : []),
        }
      : { ran: false },
  );
}
