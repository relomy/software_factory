// Shared harness for runner tests that drive one model phase through a scripted fake agent. Not a test file, but
// test-only by its `-harness` name (`npm run boundaries`), so production code cannot import it.
// The runner is built with constructor options only: a scratch source repository, a task-owned Codex home, and a
// fixture worktree whose one shared fake sandbox (`sandcastle-runner-fakes.ts`) serves the model and the checks. The
// fake answers the runner's own git, environment and temp-directory commands from `sandbox.head`, `sandbox.status`
// and `sandbox.providerKeys` (the provider keys the environment probe finds); every other command is recorded
// in `execCommands` and answered by `state.probeResult`.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import type { CorrectionAddendum, ExtraCorrection } from "./run-task-types.ts";
import {
  fakeProvider,
  fakeSandbox,
  fakeWorktrees,
  hostGit,
} from "./sandcastle-runner-fakes.ts";
import type {
  Answer,
  ModelTurn,
  RunnerOptions,
} from "./sandcastle-runner-fakes.ts";

// The part of the phase context the harness builds; runner tests replace its recorders.
export interface HarnessContext {
  currentHead: string;
  phaseAttempt: number;
  captureEvidence: (item: unknown) => Promise<unknown>;
  recordContinuation?: (record: unknown) => Promise<unknown>;
  recordCorrectionTurn?: (record: unknown) => Promise<unknown>;
  requirePullRequestText?: boolean;
  extraCorrection?: ExtraCorrection;
  correctionAddendum?: CorrectionAddendum;
}

const task = {
  id: "check-retention-test",
  request: "Run the configured check.",
  input: { head: "1".repeat(40) },
};

export async function agentPhaseHarness(
  runResult: ModelTurn,
  extra: Partial<RunnerOptions> = {},
) {
  const repositoryPath = await mkdtemp(
    join(tmpdir(), "factory-evidence-test-"),
  );
  git(repositoryPath, "init", "--quiet", "--initial-branch=main");
  git(
    repositoryPath,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "seed",
  );
  const head = git(repositoryPath, "rev-parse", "HEAD");
  const runtimeDirectory = await mkdtemp(
    join(tmpdir(), "factory-runtime-test-"),
  );
  // The task-owned state the runner checks on the host before it opens: an owner-only Codex home with its auth file.
  const hostState = await mkdtemp(join(tmpdir(), "factory-host-state-"));
  const codexHome = join(hostState, "codex-home");
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  const state: { probeResult: (command: string) => ReturnType<Answer> } = {
    probeResult: () => ({
      exitCode: 0,
      stdout: "factory-heredoc-probe\n",
      stderr: "",
    }),
  };
  const sandbox = fakeSandbox({
    head,
    answer: (command: string) => state.probeResult(command),
    run: runResult,
  });
  const runner = new SandcastlePhaseRunner({
    task: { ...task, input: { head } },
    repositoryPath,
    branch: "factory/evidence-test",
    model: "gpt-6-luna",
    codexHome,
    checks: ["npm test"],
    diagnosticsDirectory: join(runtimeDirectory, "diagnostics"),
    cacheDirectory: join(hostState, "cache"),
    runtimeDirectory,
    createWorktreeImpl: fakeWorktrees(() => sandbox).createWorktreeImpl,
    resolveGitTool: hostGit,
    sandboxProvider: fakeProvider,
    ...extra,
  });
  const evidence: unknown[] = [];
  const context: HarnessContext = {
    currentHead: head,
    phaseAttempt: 1,
    captureEvidence: async (item: unknown) => evidence.push(item),
  };
  return {
    runner,
    sandbox,
    head,
    codexHome,
    context,
    evidence,
    execCommands: sandbox.commands,
    state,
    runtimeDirectory,
    cleanup: async () => {
      await runner.close().catch(() => {});
      await rm(repositoryPath, { recursive: true, force: true });
      await rm(runtimeDirectory, { recursive: true, force: true });
      await rm(hostState, { recursive: true, force: true });
    },
  };
}
