// One phase run by the real runner and the coordinator's own phase execution, with a scripted Claude session: the tokens
// the run record gives it (#1449). As in Sandcastle, the host's copy of the session file is written only when a turn
// returns, so a turn that throws leaves the earlier turns' usage in it. Not a test file.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { makePhaseExecution } from "./phase-execution.ts";
import type { PhaseResult } from "./phase-result.ts";
import { task } from "./prompts-fixture.ts";
import type { FixChecker } from "./review-fix-checks.ts";
import { composeRunRecord } from "./run-record.ts";
import { writeSession } from "./run-summary-fixtures.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { checkRunnerResults } from "./runner-result-validation.ts";

const COMMIT = "a".repeat(40);
const PUBLISHED = "b".repeat(40);
const SESSION = "sess-1";

/** What a scripted turn can do before it replies or throws. */
export interface TurnMoves {
  // The run's deadline: `abort` passes it.
  deadline: AbortController;
  // Moves the task branch to `head`, as a turn's commit does.
  commit: (head: string) => void;
}
export type ScriptedTurn = (moves: TurnMoves) => string;

/** The usage of a session after `turns` returned turns: each adds 20 output tokens. */
export const sessionTokens = (turns: number) => ({
  input: 10,
  output: 20 * turns,
  cacheRead: 30,
  cacheWrite: 40,
  peakContext: 80,
});

/** The ways a resumed turn ends without returning; the deadline's reason is the error Sandcastle rejects with. */
export const crash: ScriptedTurn = () => {
  throw Object.assign(new Error("claude exited with code 1"), {
    name: "AgentError",
  });
};
export const DEADLINE = "the run's deadline passed";
export const cutOff: ScriptedTurn = ({ deadline }) => {
  const reason = new Error(DEADLINE);
  deadline.abort(reason);
  throw reason;
};

/** Runs `phase` with `turns` as its session's turns, in order. `commits` are the heads the turns may commit, oldest
 * first; `checkFixes` judges a pull request review's fix commits; `context` is what a browser review adds to the phase's
 * context. Gives what the phase returned or threw, and the tokens the run record reports for it. */
export async function phaseTokens(
  phase: "implementation" | "review",
  turns: ScriptedTurn[],
  {
    prReview = false,
    commits = [],
    checkFixes,
    context: added = {},
  }: {
    prReview?: boolean;
    commits?: string[];
    checkFixes?: FixChecker;
    context?: Pick<PhaseContext, "extraCorrection" | "visualRecheck">;
  } = {},
) {
  const deadline = new AbortController();
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resumed-"));
  const queue = [...turns];
  let returned = 0;
  const session = (id: string) =>
    join(
      harness.runner.claudeSessionStorage.hostProjectsDir,
      "project",
      `${id}.jsonl`,
    );
  const next = async (): Promise<object> => {
    const scripted = queue.shift();
    if (!scripted) throw new Error("no turn scripted");
    const stdout = scripted({
      deadline,
      commit: (head) => {
        harness.sandbox.head = head;
      },
    });
    returned += 1;
    await writeSession(session(SESSION), {
      reads: 1,
      exit: 2,
      output: sessionTokens(returned).output,
    });
    return {
      stdout,
      commits: [],
      iterations: [{ sessionId: SESSION }],
      resume: next,
    };
  };
  const harness = await agentPhaseHarness(next, { provider: "claude" });
  harness.state.probeResult = (command) => {
    const last = command.split(" ").at(-1) ?? "";
    if (command.startsWith("git reset --hard")) harness.sandbox.head = last;
    if (!command.startsWith("git rev-list"))
      return { exitCode: 0, stdout: "factory-heredoc-probe\n", stderr: "" };
    const line = [harness.head, ...commits];
    const [from = "", to = ""] = last.split("..");
    const between = line.slice(line.indexOf(from) + 1, line.indexOf(to) + 1);
    return { exitCode: 0, stdout: `${between.join("\n")}\n`, stderr: "" };
  };
  try {
    // An implement run's review also has a standards review session, with its own usage.
    await writeSession(session("standards-session"));
    const state = {
      taskId: task.id,
      status: "running",
      currentHead: PUBLISHED,
      startingCommit: COMMIT,
      correctionCycles: 0,
      history: [],
      checkAttempts: [],
      events: [],
      reviewedHeads: [],
      publication: {
        commit: PUBLISHED,
        pullRequest: { number: 7, url: "u", draft: true },
      },
      ...(prReview ? { pullRequestReview: { mergeBase: COMMIT } } : {}),
    };
    const { phase: run } = makePhaseExecution({
      state,
      statePath: join(stateDirectory, "state.json"),
      stateDirectory,
      task,
      options: {},
      signal: deadline.signal,
      phaseRunner: checkRunnerResults({
        run: (name: string, context: PhaseContext) =>
          harness.runner.run(name, {
            ...context,
            ...added,
            head: harness.head,
            currentHead: harness.head,
            signal: deadline.signal,
          }),
      }),
      publication: { closes: "#9" },
      acceptOnce: () => undefined,
      observe: () => {},
      observationIdentity: () => ({}),
      phaseObservation: () => undefined,
      checkFixes,
    });
    let result: PhaseResult | undefined;
    let error: unknown;
    try {
      result =
        phase === "review" ? await run("review") : await run("implementation");
    } catch (thrown) {
      error = thrown;
    }
    const tokens = composeRunRecord(state).cost.phases.at(-1)?.tokens;
    return { result, error, tokens, unspent: queue.length };
  } finally {
    await harness.cleanup();
    await rm(stateDirectory, { recursive: true, force: true });
  }
}
