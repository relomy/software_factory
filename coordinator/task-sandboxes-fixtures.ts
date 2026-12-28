import { isRecord } from "../scripts/test-support/json-reader.ts";
import type { SetupFailure } from "./sandbox-setup.ts";
import { openTaskSandboxes, type TaskWorktree } from "./task-sandboxes.ts";

// What a failed setup open throws: the error, carrying the failed command (`setupError` in sandbox-setup.ts).
export interface SetupFailureError extends Error {
  setupFailure: SetupFailure;
}

// A guard for a rejection from a failed setup open: an error whose `setupFailure` names the failed command.
export const isSetupFailureError = (
  error: unknown,
): error is SetupFailureError =>
  error instanceof Error &&
  "setupFailure" in error &&
  isRecord(error.setupFailure) &&
  typeof error.setupFailure.command === "string";

type ExecOptions = { onLine(line: string): void };
type Exec = (
  cmd: string,
  opts?: ExecOptions,
) => Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
type Request = Parameters<typeof openTaskSandboxes>[0];
type Sandbox = {
  scope: string;
  mounts?: { hostPath: string; sandboxPath: string; readonly?: boolean }[];
};

export function openRecordedSetup(
  execution: ReturnType<typeof recorder>,
  worktree: Request["worktree"],
  command: string,
  prepareSetup: Request["prepareSetup"],
) {
  return openTaskSandboxes({
    ...execution.request,
    worktree,
    setupCommands: [command],
    setupTimeoutMs: 300_000,
    prepareSetup,
  });
}

export function recorder({ exec }: { exec?: Exec } = {}) {
  const events: string[] = [];
  const sandbox = (name: string) => ({
    name,
    async close() {
      events.push(`close ${name}`);
    },
    async exec(command: string, options?: ExecOptions) {
      events.push(`exec ${name} ${command}`);
      return exec
        ? await exec(command, options)
        : { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const worktree: TaskWorktree<ReturnType<typeof sandbox>> = {
    async createSandbox({ sandbox: provider }: { sandbox: Sandbox }) {
      events.push(`sandbox ${provider.scope}`);
      return sandbox(provider.scope);
    },
    async close() {
      events.push("close worktree");
    },
  };
  const request = {
    worktree: { cwd: "/repo", branch: "factory/t", baseBranch: "abc" },
    sandboxProvider: (options: Sandbox) => options,
    optionsFor: (scope: string): Sandbox => ({ scope }),
    createWorktree: async (options: unknown) => {
      events.push(`worktree ${JSON.stringify(options)}`);
      return worktree;
    },
  };
  return { events, request, worktree };
}
