// How a phase runs: the engine's entry (`run`), which validates the phase, opens the workspace and sends the checks and
// the agent phases on their way, and the frame of an agent phase around its preflight, its turns and the phase
// outcome. Private to `coordinator/sandcastle-runner.ts`.
import { assertModelSelection } from "../model-selection.mjs";
import { attachModelWork, finishPhase } from "../phase-outcome.mjs";
import { prepareAgentPhase } from "./agent-phase-preflight.ts";
import { runAgentTurns } from "./agent-turns.ts";
import { runChecks } from "./check-execution.ts";

type Selection = { provider: string; model: string };
type Guard = {
  around: <T>(
    work: () => Promise<T>,
    options: { onInformational: unknown }
  ) => Promise<T>;
};

// What `run` reads from the phase context; the coordinator passes more.
type RunContext = Parameters<typeof runChecks>[1] & {
  observation: unknown;
  modelSelection?: Selection;
  recordSandboxHooks?: (outcome: unknown) => unknown;
  recordSandcastleIgnore?: (outcome: unknown) => unknown;
  readyForFirstTurn?: () => Promise<void>;
  recordSourceGitNotes: (notes: unknown) => void;
};

// The runner members `run` reads. They are called through the runner, never as the sibling function: the browser
// review runner overrides `runAgentPhase` and tests replace the others on an instance.
interface RunRunner {
  modelSelection: Selection | null;
  exploration: boolean;
  adoptRunRepository: (context: RunContext) => void;
  readClaudeToken: (options: { validateOnly: boolean }) => Promise<unknown>;
  open: (
    signal: AbortSignal | undefined,
    expectedHead: string | undefined,
    options: Pick<
      RunContext,
      "recordSandboxHooks" | "recordSandcastleIgnore" | "observation"
    >
  ) => Promise<void>;
  sourceGitGuard: () => Promise<Guard>;
  runAgentPhase: (phase: string, context: RunContext) => Promise<unknown>;
}

// The runner members the frame reads, with those of the preflight and the turns. The runner is read where each member
// is used, because tests replace the git readers on the instance.
type AgentRunner = Parameters<typeof prepareAgentPhase>[0] &
  Parameters<typeof runAgentTurns>[0] & {
    exec: (command: string) => Promise<{ stdout: string }>;
  };

export async function run(
  runner: RunRunner & Parameters<typeof runChecks>[0],
  phase: string,
  context: RunContext
) {
  const observation =
    runner.modelSelection?.provider === "codex"
      ? context.observation
      : undefined;
  if (phase !== "checks") {
    assertModelSelection(runner.modelSelection);
    if (
      context.modelSelection !== undefined &&
      (context.modelSelection?.provider !== runner.modelSelection!.provider ||
        context.modelSelection?.model !== runner.modelSelection!.model)
    )
      throw new Error(
        "Phase selection does not match the runner's saved requested identity"
      );
  }
  if (runner.exploration && phase !== "exploration")
    throw new Error("Explore runner only supports exploration");
  runner.adoptRunRepository(context);
  if (phase !== "checks" && runner.modelSelection!.provider === "claude")
    await runner.readClaudeToken({ validateOnly: true });
  await runner.open(context.signal, context.currentHead, {
    recordSandboxHooks: context.recordSandboxHooks,
    recordSandcastleIgnore: context.recordSandcastleIgnore,
    observation,
  });
  if (phase === "checks") {
    // Checks run model-authored code, so they get the same source-git detection as a model phase.
    const guard = await runner.sourceGitGuard();
    await context.readyForFirstTurn?.();
    const aroundChecks = (work: () => Promise<unknown>) =>
      guard.around(work, { onInformational: context.recordSourceGitNotes });
    // Baseline ref creation/retention belongs to the host, outside the guarded sandbox lifetime.
    return context.baseline
      ? await runChecks(runner, context, aroundChecks, observation)
      : await aroundChecks(() =>
          runChecks(runner, context, undefined, observation)
        );
  }
  if (
    !["implementation", "review", "correction", "exploration"].includes(phase)
  ) {
    throw new Error(`Unsupported Sandcastle phase: ${phase}`);
  }
  return await runner.runAgentPhase(phase, { ...context, observation });
}

export async function runAgentPhase(
  runner: AgentRunner,
  phase: string,
  context: Parameters<typeof prepareAgentPhase>[2] &
    Parameters<typeof runAgentTurns>[1]["context"]
): Promise<unknown> {
  const {
    beforeHead,
    built,
    boundary,
    logPath,
    continuationLogPath,
    preflightPath,
    modelLogging,
    invocationFailure,
  } = await prepareAgentPhase(runner, phase, context);
  const { result, output } = await runAgentTurns(runner, {
    phase,
    context,
    beforeHead,
    built,
    boundary,
    logPath,
    continuationLogPath,
    preflightPath,
    modelLogging,
    invocationFailure,
  });

  try {
    return await finishPhase(
      phase,
      { result, output, beforeHead },
      {
        readHead: () => runner.readHead(),
        readWorkingTreeStatus: () => runner.readWorkingTreeStatus(),
        summarizeUncommittedChanges: (status: string) =>
          summarizeUncommittedChanges(runner, status),
      }
    );
  } catch (error) {
    await attachModelWork(error, phase, output, beforeHead, {
      readHead: () => runner.readHead(),
    });
    throw error;
  }
}

async function summarizeUncommittedChanges(
  runner: Pick<AgentRunner, "exec">,
  status: string
) {
  const diffStat = (await runner.exec("git diff --stat HEAD")).stdout.trim();
  const untracked = status.split("\n").filter((line) => line.startsWith("??"));
  return [diffStat, ...untracked].filter(Boolean).join("\n");
}
