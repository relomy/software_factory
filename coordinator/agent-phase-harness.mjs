// Shared harness for runner tests that drive one model phase through a scripted fake agent. Not a test file.
// The runner is built with constructor options only: a scratch source repository, a task-owned Codex home, and a
// fixture worktree whose one fake sandbox serves the model and the checks. The fake answers the runner's own git,
// environment and temp-directory commands from `sandbox.head`, `sandbox.status` and `sandbox.providerKeys` (the
// provider keys the environment probe finds); every other command is recorded
// in `execCommands` and answered by `state.probeResult`. This file is not named as test-only, so it cannot import the
// shared fakes of `sandcastle-runner-fakes.ts` (`npm run boundaries`); its fake is the small one below.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitChildEnv } from "./git-env.mjs";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", env: gitChildEnv() }).trim();

const task = {
  id: "check-retention-test",
  request: "Run the configured check.",
  input: { head: "1".repeat(40) },
};

export async function agentPhaseHarness(runResult, extra = {}) {
  const repositoryPath = await mkdtemp(
    join(tmpdir(), "factory-evidence-test-")
  );
  git("init", "--quiet", "--initial-branch=main", repositoryPath);
  git(
    "-C",
    repositoryPath,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "seed"
  );
  const head = git("-C", repositoryPath, "rev-parse", "HEAD");
  const runtimeDirectory = await mkdtemp(
    join(tmpdir(), "factory-runtime-test-")
  );
  // The task-owned state the runner checks on the host before it opens: an owner-only Codex home with its auth file.
  const hostState = await mkdtemp(join(tmpdir(), "factory-host-state-"));
  const codexHome = join(hostState, "codex-home");
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  const execCommands = [];
  const state = {
    probeResult: () => ({
      exitCode: 0,
      stdout: "factory-heredoc-probe\n",
      stderr: "",
    }),
  };
  const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
  const sandbox = {
    head,
    status: "",
    providerKeys: [],
    run: runResult,
    async exec(command) {
      if (command === "git rev-parse HEAD") return ok(`${sandbox.head}\n`);
      if (command === "git status --porcelain --untracked-files=all")
        return ok(sandbox.status);
      if (command.startsWith("node -e "))
        return ok(JSON.stringify(sandbox.providerKeys));
      // The check temp root is beneath the runtime mount, so a real sandbox creates it on the host.
      if (/^(?:mkdir -p|chmod 700) '/u.test(command)) {
        execFileSync("sh", ["-c", command]);
        return ok();
      }
      execCommands.push(command);
      return state.probeResult(command);
    },
    async close() {},
  };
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
    createWorktreeImpl: async () => ({
      createSandbox: async () => sandbox,
      close: async () => {},
    }),
    resolveGitTool: () =>
      execFileSync("sh", ["-c", "command -v git"], {
        encoding: "utf8",
        env: gitChildEnv(),
      }).trim(),
    // seatbelt() refuses to construct off macOS; the fixture provider records the options instead.
    sandboxProvider: (options) => ({ provider: "fixture-seatbelt", options }),
    ...extra,
  });
  const evidence = [];
  const context = {
    currentHead: head,
    phaseAttempt: 1,
    captureEvidence: async (item) => evidence.push(item),
  };
  return {
    runner,
    sandbox,
    head,
    codexHome,
    context,
    evidence,
    execCommands,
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
