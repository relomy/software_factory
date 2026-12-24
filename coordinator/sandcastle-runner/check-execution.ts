// How the deterministic checks run: each attempt in a sandbox of its own, each command under a deadline and with a
// task-owned temp directory, and the diagnostics a failed or timed-out check leaves. Private to
// `coordinator/sandcastle-runner.ts`.
import { describeLimit } from "../check-timeout.ts";
import type { CheckTimeoutDiagnostic } from "../check-timeout.ts";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { observeOperation, observeSetup } from "../phase-observations.ts";
import { setupFinding } from "../sandbox-setup.ts";
import type { Diagnostics } from "./diagnostics.ts";
import { checkOutputExcerpt } from "../check-output-excerpt.ts";
import { errorMessageText } from "../error-output.ts";
import { closeExecution } from "../execution-cleanup.ts";
import { withStopCode } from "../stop-code.ts";
import { shellQuote } from "../shell-quote.ts";

export const PARTIAL_OUTPUT_LIMIT = 64 * 1024;

// What a check sandbox returns for a command, and the sandbox that runs it.
interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface CheckSandbox {
  exec: (
    command: string,
    options?: { onLine?: (line: string) => void },
  ) => Promise<CommandResult>;
  close?: () => Promise<unknown>;
}

// The attempt a check run belongs to; `head` is the baseline commit, set for a baseline run only.
interface CheckContext {
  baseline?: boolean;
  head?: string;
  checkAttempt?: number;
  currentHead?: string;
  signal?: AbortSignal;
  // A check that times out stops its own sandbox only, not the whole task workspace (see `execWithDeadline`).
  keepWorkspaceOnTimeout?: boolean;
}

interface SetupFailureError {
  setupFailure?: Parameters<typeof setupFinding>[0];
}

// A check failure carries what the check printed before it stopped and the diagnostics written for it.
interface CheckFailure extends Error {
  partialStdout?: string;
  partialStdoutAvailable?: boolean;
  partialStdoutTruncated?: boolean;
  closeError?: string;
  diagnostics?: string[];
  checkDiagnostic?: unknown;
  timedOut?: boolean;
  limitMs?: number;
}

// The diagnostic written for a check that errored without hitting its limit: the timeout diagnostic without its
// timeout fields.
type CheckErrorDiagnostic = Omit<
  CheckTimeoutDiagnostic,
  "timedOut" | "limitMs" | "command" | "skippedChecks"
>;

/** The name of the check at `index` in the configured list: `check-01` for the first. */
function checkName(index: number) {
  return `check-${String(index + 1).padStart(2, "0")}`;
}

type AroundChecks =
  | ((work: () => Promise<unknown>) => Promise<unknown>)
  | undefined;

// The runner members each function reads; the runner class satisfies these structurally.
interface ChecksRunner extends ChecksInRunner {
  taskSandboxes:
    | {
        withBaselineChecks: (
          head: string,
          run: (sandbox: CheckSandbox) => Promise<unknown>,
          aroundBaselineChecks: AroundChecks,
          setup: (record: unknown) => void,
        ) => Promise<unknown>;
        withChecks: (
          run: (sandbox: CheckSandbox) => Promise<unknown>,
          setup: (record: unknown) => void,
        ) => Promise<unknown>;
      }
    | undefined;
}

interface ChecksInRunner {
  checks: string[];
  commandTimeoutMs: number;
  task: { input: { head?: string } };
  nativeExecutionStarted: boolean;
  prepareCheckEnvironment: (sandbox: CheckSandbox) => Promise<string>;
  execWithDeadline: (
    command: string,
    milliseconds: number,
    signal: AbortSignal | undefined,
    checkSandbox: CheckSandbox,
    keepWorkspace?: boolean,
  ) => Promise<CommandResult>;
  diagnostics: Pick<Diagnostics, "write" | "checkFiles">;
}

interface PrepareRunner {
  runtimeDirectory: string;
  exec: (command: string, sandbox: CheckSandbox) => Promise<unknown>;
}

interface DeadlineRunner {
  close: () => Promise<unknown>;
}

// Every checks attempt runs in a checks sandbox of its own with the repo's setup run in it first; a baseline
// run (`context.baseline`, `context.head` = the baseline commit) uses a throwaway worktree at that commit
// instead. The task worktree is never touched. Failed setup is a failed result, so it is attributed like a check.
export async function runChecks(
  runner: ChecksRunner,
  context: CheckContext,
  aroundBaselineChecks: AroundChecks,
  observation: unknown,
) {
  const scope = context.baseline ? "baseline" : "head";
  const setup = (record: unknown) =>
    observeSetup(
      observation as Parameters<typeof observeSetup>[0],
      scope,
      record as Parameters<typeof observeSetup>[2],
    );
  const run = (sandbox: CheckSandbox) =>
    runChecksIn(runner, context, sandbox, observation, scope);
  try {
    return context.baseline
      ? await runner.taskSandboxes!.withBaselineChecks(
          context.head!,
          run,
          aroundBaselineChecks,
          setup,
        )
      : await runner.taskSandboxes!.withChecks(run, setup);
  } catch (error) {
    if (!(error as SetupFailureError | undefined)?.setupFailure) throw error;
    return {
      result: "failed",
      findings: [setupFinding((error as SetupFailureError).setupFailure!)],
      setupFailure: (error as SetupFailureError).setupFailure,
    };
  }
}

export async function runChecksIn(
  runner: ChecksInRunner,
  context: CheckContext,
  sandbox: CheckSandbox,
  observation: unknown,
  scope: string,
) {
  const checkTempRoot = await runner.prepareCheckEnvironment(sandbox);
  const failures = [];
  const diagnostics: string[] = [];
  const attempt = context.checkAttempt ?? 1;
  for (const [index, command] of runner.checks.entries()) {
    context.signal?.throwIfAborted();
    const name = checkName(index);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
    const checkTempDirectory = await mkdtemp(join(checkTempRoot, "check-"));
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
    await chmod(checkTempDirectory, 0o700);
    try {
      const {
        stdout,
        stderr,
        error: metadataName,
      } = runner.diagnostics.checkFiles(context.baseline, attempt, name);
      let result: CommandResult;
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
        result = await observeOperation<CommandResult>(
          observation as Parameters<typeof observeOperation>[0],
          { kind: "check", scope, sequence: index + 1 },
          () =>
            runner.execWithDeadline(
              `TMPDIR=${shellQuote(checkTempDirectory)} ${command}`,
              runner.commandTimeoutMs,
              context.signal,
              sandbox,
              context.keepWorkspaceOnTimeout,
            ),
          (execution: CommandResult) =>
            execution.exitCode === 0 ? "completed" : "failed",
        );
      } catch (error) {
        const failure: CheckFailure =
          error instanceof Error ? error : new Error(String(error));
        const partialStdout =
          typeof failure.partialStdout === "string"
            ? failure.partialStdout
            : "";
        if (failure.partialStdoutAvailable) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
          await runner.diagnostics.write(stdout, partialStdout);
          diagnostics.push(stdout);
        }
        const errored: CheckErrorDiagnostic = {
          result: "error",
          head: context.currentHead ?? runner.task.input.head,
          attempt,
          check: name,
          reason: failure.message,
          partialOutput: {
            stdout: failure.partialStdoutAvailable ? "captured" : "unavailable",
            stderr: "unavailable",
            stdoutTruncated: Boolean(failure.partialStdoutTruncated),
          },
        };
        const diagnostic: CheckErrorDiagnostic | CheckTimeoutDiagnostic =
          failure.timedOut
            ? {
                ...errored,
                timedOut: true,
                limitMs: failure.limitMs ?? runner.commandTimeoutMs,
                command,
                skippedChecks: runner.checks
                  .slice(index + 1)
                  .map((_, later) => checkName(index + 1 + later)),
              }
            : errored;
        // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
        await runner.diagnostics.write(
          metadataName,
          `${JSON.stringify(diagnostic, null, 2)}\n`,
        );
        diagnostics.push(metadataName);
        failure.diagnostics = diagnostics;
        failure.checkDiagnostic = diagnostic;
        throw failure;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
      await runner.diagnostics.write(stdout, result.stdout);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
      await runner.diagnostics.write(stderr, result.stderr);
      diagnostics.push(stdout, stderr);
      if (result.exitCode !== 0) {
        const output = `${result.stdout}\n${result.stderr}`.trim();
        failures.push(
          `${name} exited with code ${result.exitCode}${output ? `\n${checkOutputExcerpt(output)}` : ""}`,
        );
      }
    } finally {
      if (!runner.nativeExecutionStarted)
        // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
        await rm(checkTempDirectory, { recursive: true, force: true });
    }
  }
  return failures.length === 0
    ? { result: "passed", diagnostics }
    : { result: "failed", findings: failures, diagnostics };
}

export async function prepareCheckEnvironment(
  runner: PrepareRunner,
  sandbox: CheckSandbox,
) {
  const tempRoot = join(runner.runtimeDirectory, "tmp");
  await runner.exec(`mkdir -p ${shellQuote(tempRoot)}`, sandbox);
  await runner.exec(`chmod 700 ${shellQuote(tempRoot)}`, sandbox);
  return tempRoot;
}

export async function execWithDeadline(
  runner: DeadlineRunner,
  command: string,
  milliseconds: number,
  signal: AbortSignal | undefined,
  checkSandbox: CheckSandbox,
  keepWorkspace = false,
) {
  let partialStdout = "";
  let partialStdoutTruncated = false;
  const execPromise = checkSandbox.exec(command, {
    onLine: (line: string) => {
      const next = `${partialStdout}${partialStdout ? "\n" : ""}${line}`;
      if (next.length > PARTIAL_OUTPUT_LIMIT) {
        partialStdout = next.slice(-PARTIAL_OUTPUT_LIMIT);
        partialStdoutTruncated = true;
      } else {
        partialStdout = next;
      }
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortHandler: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const timeout: CheckFailure = withStopCode(
        new Error(
          `Deterministic check exceeded its ${describeLimit(milliseconds)} limit`,
        ),
        "timeout",
      );
      timeout.timedOut = true;
      timeout.limitMs = milliseconds;
      reject(timeout);
    }, milliseconds);
    abortHandler = () => reject(signal!.reason ?? new Error("Run aborted"));
    signal?.addEventListener("abort", abortHandler, { once: true });
    if (signal?.aborted) abortHandler();
  });
  try {
    return await Promise.race([execPromise, interrupted]);
  } catch (error) {
    const failure: CheckFailure =
      error instanceof Error ? error : new Error(String(error));
    failure.partialStdout = partialStdout;
    failure.partialStdoutAvailable = true;
    failure.partialStdoutTruncated = partialStdoutTruncated;
    try {
      // A pull request review's fix check runs while the review's own sandbox is open and still needed: stop the check's
      // sandbox, not the workspace.
      await (keepWorkspace ? closeExecution(checkSandbox) : runner.close());
    } catch (closeError) {
      failure.closeError = errorMessageText(closeError);
    }
    throw failure;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abortHandler!);
  }
}
