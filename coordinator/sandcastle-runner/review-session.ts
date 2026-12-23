// How a pull request review's later turns resume the review's session with a result schema of their own (ADR 0019).
// Sandcastle's `result.resume()` keeps the first turn's launch flags, so the list, settle, fix and retake turns (the
// retake's reply has the fix turn's schema) and the repair (with no schema) go through `sandbox.run({ agent, prompt, resumeSession })`, which takes an agent and so its flags.
// Private to `coordinator/sandcastle-runner/agent-turns.ts`.
import { join } from "node:path";
import { writePrivate } from "../private-files.ts";
import {
  PR_REVIEW_FIX,
  PR_REVIEW_LIST,
  PR_REVIEW_SETTLE,
} from "../pr-review-result.ts";
import { prReviewTurnSchema, type ResultSchema } from "../result-schema.ts";

/** The turns that resume through `sandbox.run`: `repair` is the fix turn's repair, whose reply is not read. */
export type ReviewRunTurn = "list" | "settle" | "fix" | "repair" | "retake";

const TURN_RESULTS = {
  list: PR_REVIEW_LIST,
  settle: PR_REVIEW_SETTLE,
  fix: PR_REVIEW_FIX,
  retake: PR_REVIEW_FIX,
} as const;
// The review's resumed turns, each with a raw model log made private before the turns.
export const REVIEW_TURN_LOGS = [
  "screenshots",
  "check",
  "settle",
  "fix",
  "repair",
  "description",
  "retake",
] as const;

const COMPLETION_TIMEOUT_SECONDS = 15;

/** What a model turn gives for the next one: the session ids of its iterations. */
interface Resumable {
  iterations?: Array<{ sessionId?: string }>;
}

/** The sessions of one phase: `prepare` makes each turn's schema (and for Codex its file, in the agent's temporary
 * directory, the one place the sandbox lets the model's process read what the coordinator writes for it, ADR 0004), and
 * `continueSession` resumes a turn's session with `prompt`. A pull request review's list, settle, fix and repair turns
 * (`turnName`) run through `sandbox.run`, each with its own schema, or none for the repair; every other turn is
 * Sandcastle's own `resume`, which keeps the first turn's launch flags. */
export function reviewSessions<
  Turn extends Resumable & {
    resume?: (prompt: string, options: { logging: unknown }) => Promise<Turn>;
  },
>({
  prReview,
  phase,
  runner,
  agent,
  idleTimeoutSeconds,
  signal,
  logging,
}: {
  prReview: boolean;
  phase: string;
  runner: { sandbox: { run: (options: unknown) => Promise<Turn> } | undefined };
  agent: (
    schema: ResultSchema | undefined,
    file: string | undefined,
  ) => Promise<unknown>;
  idleTimeoutSeconds: number;
  signal: AbortSignal | undefined;
  logging: (file: string) => unknown;
}) {
  const schemas = new Map<ReviewRunTurn, ResultSchema>();
  const files = new Map<ReviewRunTurn, string>();
  return {
    prepare(agentTempDirectory: string, codex: boolean) {
      if (!prReview) return;
      for (const [turn, result] of Object.entries(TURN_RESULTS)) {
        const name = turn as ReviewRunTurn;
        const schema = prReviewTurnSchema(result);
        schemas.set(name, schema);
        if (!codex) continue;
        const file = join(agentTempDirectory, `result-schema-${turn}.json`);
        writePrivate(file, JSON.stringify(schema));
        files.set(name, file);
      }
    },
    async continueSession(
      from: Turn,
      prompt: string,
      logFile: string,
      turnName?: ReviewRunTurn,
    ): Promise<Turn> {
      const turnLogging = logging(logFile);
      if (!prReview || turnName === undefined)
        return from.resume!(prompt, { logging: turnLogging });
      const sessionId = from.iterations?.[0]?.sessionId;
      if (!sessionId)
        throw new Error("The review's session has no id to resume");
      return runner.sandbox!.run({
        name: `factory-${phase}`,
        agent: await agent(schemas.get(turnName), files.get(turnName)),
        prompt,
        resumeSession: sessionId,
        maxIterations: 1,
        idleTimeoutSeconds,
        completionTimeoutSeconds: COMPLETION_TIMEOUT_SECONDS,
        signal,
        logging: turnLogging,
      });
    },
  };
}
