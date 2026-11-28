import { openTaskSandboxes } from "./task-sandboxes.mjs";

export function openRecordedSetup(execution, worktree, command, prepareSetup) {
  return openTaskSandboxes({
    ...execution.request,
    worktree,
    setupCommands: [command],
    setupTimeoutMs: 300_000,
    prepareSetup,
  });
}

export function recorder({ exec } = {}) {
  const events = [];
  const sandbox = (name) => ({
    name,
    async close() {
      events.push(`close ${name}`);
    },
    async exec(command, options) {
      events.push(`exec ${name} ${command}`);
      return exec
        ? await exec(command, options)
        : { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const worktree = {
    async createSandbox({ sandbox: provider }) {
      events.push(`sandbox ${provider.scope}`);
      return sandbox(provider.scope);
    },
    async close() {
      events.push("close worktree");
    },
  };
  const request = {
    worktree: { cwd: "/repo", branch: "factory/t", baseBranch: "abc" },
    sandboxProvider: (options) => options,
    optionsFor: (scope) => ({ scope }),
    createWorktree: async (options) => {
      events.push(`worktree ${JSON.stringify(options)}`);
      return worktree;
    },
  };
  return { events, request, worktree };
}
