// What an agent phase does before the model runs: refuse a dirty worktree, build the prompt, count the attempt, name
// the logs and record the boundary, then prepare the agent's temporary directory and probe the sandbox with it.
// Private to `coordinator/sandcastle-runner.ts`.
import { chmod, copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { captureRepositorySnapshot } from "../host-git-tool.ts";
import {
  createModelFailureCapture,
  retainModelFailure,
} from "../model-failure-output.ts";
import { buildPhasePrompt } from "../prompts.ts";
import { createAgentStreamLog } from "./agent-stream-log.ts";
import { shellQuote } from "../shell-quote.ts";
import type { Diagnostics } from "./diagnostics.ts";

// What the agent sandbox returns for a probe command.
interface ProbeResult {
  exitCode: number;
  stdout: string;
  stderr?: string;
}

// The phase context members this module reads; the coordinator passes more.
interface PreflightContext {
  currentHead?: string;
  phaseAttempt?: number;
  signal?: AbortSignal;
}

// The runner members each function reads; the runner class satisfies these structurally.
interface TempDirectoryRunner {
  runtimeDirectory: string;
  modelSelection: { provider: string };
}

interface ProbeRunner {
  modelSelection: { provider: string };
  sandbox: { exec: (command: string) => Promise<ProbeResult> } | undefined;
}

interface PreflightRunner {
  readHead: () => Promise<string>;
  readWorkingTreeStatus: () => Promise<string>;
  task: { id: string };
  checks: string[];
  phaseCounts: Map<string, number>;
  diagnostics: Pick<Diagnostics, "write" | "phaseFiles" | "modelError">;
  sourceRepositoryPath: string;
  gitToolPath: string;
  runId: string | undefined;
  model: string;
  modelSelection: { provider: string };
  branch: string;
  codexHome: string | undefined;
  deadlineMinutes: number;
  nativeFailure: (
    error: unknown,
    signal: AbortSignal | undefined,
    phase: string,
    count: number,
  ) => Promise<unknown>;
}

// Refuse a worktree that is not the coordinator's clean reviewed head, then lay out what the phase needs before the
// model runs. The first diagnostic write records the boundary with `modelInvoked: false`.
export async function prepareAgentPhase(
  runner: PreflightRunner,
  phase: string,
  context: PreflightContext,
) {
  const beforeHead = await runner.readHead();
  const beforeStatus = await runner.readWorkingTreeStatus();
  if (beforeHead !== context.currentHead || beforeStatus) {
    throw new Error(
      `Refusing ${phase}: worktree does not match the coordinator's clean reviewed head`,
    );
  }

  const built = await buildPhasePrompt(
    phase,
    runner.task as Parameters<typeof buildPhasePrompt>[1],
    context,
    runner.checks,
  );
  const count =
    context.phaseAttempt ?? (runner.phaseCounts.get(phase) ?? 0) + 1;
  runner.phaseCounts.set(phase, count);
  const { logPath, continuationLogPath, correctionLogPath, preflightPath } =
    runner.diagnostics.phaseFiles(phase, count);
  const sourceBefore = await captureRepositorySnapshot(
    runner.sourceRepositoryPath,
    runner.gitToolPath,
  );
  const boundary = {
    invocation: {
      runner: "sandcastle",
      runId: runner.runId,
      coordinatorPid: process.pid,
      model: runner.model,
      modelSelection: runner.modelSelection,
      sourceRepositoryPath: runner.sourceRepositoryPath,
      branch: runner.branch,
      authDirectory: runner.codexHome,
      deadlineMinutes: runner.deadlineMinutes,
      checks: runner.checks,
      providerFallback: "none",
    },
    sourceBefore,
    taskWorktreeBefore: { head: beforeHead, status: beforeStatus },
    modelInvoked: false,
  };
  await runner.diagnostics.write(
    preflightPath.split("/").at(-1)!,
    `${JSON.stringify(boundary, null, 2)}\n`,
  );
  // Each model turn's stderr and JSON event stream; see model-failure-output.ts.
  const failureCapture = createModelFailureCapture();
  const modelLogging = (path: string) => {
    failureCapture.beginTurn();
    const streamLog = createAgentStreamLog(path);
    return {
      type: "file",
      path,
      onAgentStreamEvent: (
        event: { type?: string; line?: unknown } | null | undefined,
      ) => {
        if (event?.type === "raw" && typeof event.line === "string")
          streamLog.append(event.line);
        failureCapture.onAgentStreamEvent(event);
      },
    };
  };
  // Only a failed agent invocation (not a guard, resume bookkeeping or result failure) keeps model output.
  // Claude's failure text is deliberately fixed (see `nativeFailure`), so nothing is appended to it.
  // `label` names the error files: the standards review's session names its own, so it never overwrites the review's.
  const invocationFailure = async (error: unknown, label = phase) => {
    if (runner.modelSelection.provider !== "claude" && !context.signal?.aborted)
      await retainModelFailure(error, failureCapture, (contents: string) =>
        runner.diagnostics.write(
          runner.diagnostics.modelError(label, count),
          contents,
        ),
      );
    return runner.nativeFailure(error, context.signal, label, count);
  };
  return {
    beforeHead,
    built,
    boundary,
    logPath,
    continuationLogPath,
    correctionLogPath,
    preflightPath,
    modelLogging,
    invocationFailure,
  };
}

// Task-owned, owner-only agent TMPDIR beneath the writable runtime mount, created like the check temp roots.
export async function createAgentTempDirectory(runner: TempDirectoryRunner) {
  const root = join(runner.runtimeDirectory, "tmp");
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const directory = await mkdtemp(join(root, "agent-"));
  await chmod(directory, 0o700);
  if (runner.modelSelection.provider === "claude")
    await writeClaudeShellFiles(directory);
  return directory;
}

// What a Claude phase's shell and Bash hook read, in a directory beneath the agent's temporary directory: the
// `.zshenv` `ZDOTDIR` points at, and a copy of the hook the model sandbox can read.
export function claudeShellDirectory(tempDirectory: string) {
  return join(tempDirectory, "claude-shell");
}

export function claudeHookPath(tempDirectory: string) {
  return join(claudeShellDirectory(tempDirectory), "claude-bash-hook.ts");
}

async function writeClaudeShellFiles(tempDirectory: string) {
  const directory = claudeShellDirectory(tempDirectory);
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, ".zshenv"), `${CLAUDE_ZSH_OPTIONS}\n`, {
    mode: 0o600,
  });
  await copyFile(
    join(import.meta.dirname, "claude-bash-hook.ts"),
    claudeHookPath(tempDirectory),
  );
}

// `SH_WORD_SPLIT` splits an unquoted `$F` as bash does; `NO_NOMATCH` passes an unmatched glob such as `--include=*.ts`
// through instead of failing. Not bash: macOS's bash 3.2 mangles a heredoc message holding an apostrophe or a `)`.
const CLAUDE_ZSH_OPTIONS = "setopt SH_WORD_SPLIT NO_NOMATCH";

// Fail before the model if git or a zsh heredoc cannot work with the agent's temporary directory.
export async function probeAgentSandbox(
  runner: ProbeRunner,
  tempDirectory: string,
) {
  const environment = agentTempEnvironment(tempDirectory);
  const claude = runner.modelSelection.provider === "claude";
  const prefix = `TMPDIR=${shellQuote(environment.TMPDIR)} TMPPREFIX=${shellQuote(environment.TMPPREFIX)}`;
  const zshPrefix = claude
    ? `${prefix} ZDOTDIR=${shellQuote(claudeShellEnvironment(tempDirectory).ZDOTDIR)}`
    : prefix;
  const probeFile = join(tempDirectory, "heredoc-probe");
  // A Claude phase's shell also has to split an unquoted `$F` and pass an unmatched glob through, which the probe
  // reports by exit code, so its stdout stays the heredoc's text.
  const options = claude
    ? `F="a b"; set -- $F; [ "$#" = 2 ] || { echo '$F did not split' >&2; exit 1; }\n[ "$(echo --include=*.nosuchext)" = '--include=*.nosuchext' ] || { echo 'an unmatched glob failed' >&2; exit 1; }\n`
    : "";
  const heredoc = `${options}cat > ${shellQuote(probeFile)} <<'FACTORY_PROBE'\nfactory-heredoc-probe\nFACTORY_PROBE\ncat ${shellQuote(probeFile)} && rm ${shellQuote(probeFile)}`;
  const probes = [
    {
      name: "git status",
      command: `${prefix} git status --porcelain`,
      ok: () => true,
    },
    {
      name: claude ? "zsh heredoc and word splitting" : "zsh heredoc",
      command: `${zshPrefix} zsh -c ${shellQuote(heredoc)}`,
      ok: (result: ProbeResult) =>
        result.stdout.trim() === "factory-heredoc-probe",
    },
  ];
  for (const probe of probes) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
    const result = await runner.sandbox!.exec(probe.command);
    if (result.exitCode !== 0 || !probe.ok(result)) {
      throw new Error(
        `Agent sandbox preflight probe "${probe.name}" failed with exit code ${result.exitCode} (TMPDIR=${environment.TMPDIR}, TMPPREFIX=${environment.TMPPREFIX}); the model was not invoked: ${`${result.stderr ?? ""}`.trim().slice(-500)}`,
      );
    }
  }
}

// The temporary settings of an agent phase: shared by the model env and the preflight probe so they cannot drift.
// zsh puts heredoc files under TMPPREFIX (default /tmp/zsh), which Seatbelt denies, so TMPDIR alone is not enough.
export function agentTempEnvironment(tempDirectory: string) {
  return { TMPDIR: tempDirectory, TMPPREFIX: join(tempDirectory, "zsh-") };
}

// The `ZDOTDIR` of a Claude phase's shell, which makes zsh read the task's `.zshenv`. Only the model's shell gets it:
// not the checks, the setup commands or the hook gate. The host's own zsh startup files are not read from it.
export function claudeShellEnvironment(tempDirectory: string) {
  return { ZDOTDIR: claudeShellDirectory(tempDirectory) };
}
