// What an agent phase does once the model's turns are over, whether the phase was accepted or failed: remove the
// agent's temporary directory, record the post-run snapshots, present the raw logs and make what the run left private.
// Private to `coordinator/sandcastle-runner.ts`.
import { streamLogPath } from "./agent-stream-log.ts";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { captureRepositorySnapshot } from "../host-git-tool.ts";
import { makeTreePrivate } from "../private-files.ts";
import type { Diagnostics } from "./diagnostics.ts";
import { errorMessageText } from "../error-output.ts";
import { isMissing } from "../missing-file.ts";

// The runner members the cleanup reads; the runner class satisfies this structurally.
interface CleanupRunner {
  nativeExecutionStarted: boolean;
  sourceRepositoryPath: string;
  gitToolPath: string;
  readHead: () => Promise<string>;
  readWorkingTreeStatus: () => Promise<string>;
  diagnostics: Pick<Diagnostics, "write">;
  modelSelection: { provider: string };
  claudeSessionStorage: { hostProjectsDir: string };
  codexSessionStorage: { hostSessionsDir: string };
}

// What `runAgentPhase` knows when its `finally` runs. `continuation` and `read` are only set once the phase got that far.
interface CleanupState {
  agentTempDirectory: string | undefined;
  boundary: Record<string, unknown>;
  preflightPath: string;
  logPath: string;
  continuationLogPath: string;
  correctionLogPath: string;
  continuation: { firstRead: { kind: string }; resumed: boolean } | undefined;
  correction: { resumed: boolean } | undefined;
  read: { kind: string } | undefined;
  accepted: boolean;
}

// The `finally` of `runAgentPhase`. The git reads go through the runner, because the browser review runner routes them
// through its own `exec` while its review sandbox is the runner's `sandbox`.
export async function cleanupAgentPhase(
  runner: CleanupRunner,
  {
    agentTempDirectory,
    boundary,
    preflightPath,
    logPath,
    continuationLogPath,
    correctionLogPath,
    continuation,
    correction,
    read,
    accepted,
  }: CleanupState,
) {
  if (agentTempDirectory && !runner.nativeExecutionStarted)
    await rm(agentTempDirectory, { recursive: true, force: true });
  boundary.sourceAfter = await captureRepositorySnapshot(
    runner.sourceRepositoryPath,
    runner.gitToolPath,
  );
  try {
    boundary.taskWorktreeAfter = {
      head: await runner.readHead(),
      status: await runner.readWorkingTreeStatus(),
    };
  } catch (error) {
    boundary.taskWorktreeAfter = {
      unavailable: errorMessageText(error),
    };
  }
  await runner.diagnostics.write(
    preflightPath.split("/").at(-1)!,
    `${JSON.stringify(boundary, null, 2)}\n`,
  );
  for (const [path, valid] of [
    [
      logPath,
      continuation
        ? continuation.firstRead.kind === "valid"
        : read?.kind === "valid",
    ],
    [continuationLogPath, continuation?.resumed && read?.kind === "valid"],
    [correctionLogPath, correction?.resumed && read?.kind === "valid"],
  ] as const) {
    const rawPath = path.replace(/\.log$/, ".raw.log");
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
    await chmodIfPresent(rawPath);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
    await chmodIfPresent(streamLogPath(rawPath));
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
      const raw = await readFile(rawPath);
      // Sandcastle FileDisplay appends terminal status after model output, followed only by
      // context-window lines. Match that suffix once; identical model prose must survive.
      // Presentation only: retain the native diagnostic bytes in the raw log.
      const presented =
        accepted && valid
          ? Buffer.from(
              raw
                .toString("latin1")
                .replace(
                  /^Run complete: reached 1 iteration\(s\) without completion signal\.\r?\n(?=(?:Context window: [^\n]*\n)*$(?![\s\S]))/m,
                  "",
                ),
              "latin1",
            )
          : raw;
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
      await writeFile(path, presented, { mode: 0o600 });
    } catch (error) {
      // oxlint-disable-next-line eslint/no-unsafe-finally -- An unexpected diagnostic-write failure must fail the phase instead of returning an accepted result.
      if (
        !isMissing(error) &&
        (error as NodeJS.ErrnoException).code !== "EACCES"
      )
        throw error;
    }
  }
  await chmodIfPresent(logPath);
  await chmodIfPresent(continuationLogPath);
  await chmodIfPresent(correctionLogPath);
  // Sandcastle copied the session onto the host; it holds the prompt and the model's output.
  await makeTreePrivate(
    runner.modelSelection.provider === "claude"
      ? runner.claudeSessionStorage.hostProjectsDir
      : runner.codexSessionStorage.hostSessionsDir,
  );
}

async function chmodIfPresent(path: string) {
  try {
    await chmod(path, 0o600);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}
