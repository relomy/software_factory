// Shared harness for runner tests that drive one model phase through a scripted fake agent. Not a test file.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitChildEnv } from "./git-env.mjs";
import { SandcastlePhaseRunner } from "./sandcastle-runner.mjs";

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
  const runner = new SandcastlePhaseRunner({
    task: { ...task, input: { head } },
    repositoryPath,
    branch: "factory/evidence-test",
    model: "gpt-6-luna",
    codexHome: "/task/codex-home",
    checks: ["npm test"],
    diagnosticsDirectory: join(runtimeDirectory, "diagnostics"),
    cacheDirectory: "/task/cache",
    runtimeDirectory,
    ...extra,
  });
  runner.gitToolPath = "git";
  runner.open = async () => {};
  runner.readHead = async () => head;
  runner.readWorkingTreeStatus = async () => "";
  runner.writeDiagnostic = async () => {};
  const execCommands = [];
  const state = {
    probeResult: () => ({
      exitCode: 0,
      stdout: "factory-heredoc-probe\n",
      stderr: "",
    }),
  };
  runner.sandbox = {
    run: runResult,
    exec: async (command) => {
      execCommands.push(command);
      return state.probeResult(command);
    },
  };
  const evidence = [];
  const context = {
    currentHead: head,
    phaseAttempt: 1,
    captureEvidence: async (item) => evidence.push(item),
  };
  return {
    runner,
    context,
    evidence,
    execCommands,
    state,
    runtimeDirectory,
    cleanup: async () => {
      await rm(repositoryPath, { recursive: true, force: true });
      await rm(runtimeDirectory, { recursive: true, force: true });
    },
  };
}
