#!/usr/bin/env node
// Model-free integration check: real Sandcastle createSandbox + real Seatbelt, native named-branch worktree.
// No model, no network writes, no credentials (a dummy task-owned auth.json satisfies the runner's preflight).
// Not part of `node --test coordinator/*.test.mjs`; run: node coordinator/native-worktree-check.ts [--output <dir>]
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitChildEnv } from "./git-env.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import type { RunnerSettings } from "./sandcastle-runner/runner-settings.ts";

type PhaseContext = Parameters<SandcastlePhaseRunner["run"]>[1];

const argv = process.argv.slice(2);
const outputIndex = argv.indexOf("--output");
const outputPath =
  outputIndex >= 0 ? resolve(argv[outputIndex + 1]!) : undefined;
const keep = argv.includes("--keep");
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=Check",
      "-c",
      "user.email=check@example.com",
      ...args,
    ],
    { encoding: "utf8", env: gitChildEnv() }
  ).trim();

interface StepEvidence {
  name: string;
  command: string;
  exitCode?: number;
  stdout: string;
  stderr?: string;
  result?: string;
}

// The real sandbox carries its worktree path; the runner's own Sandbox type does not name it.
type SandboxWithWorktree = NonNullable<SandcastlePhaseRunner["sandbox"]> & {
  worktreePath: string;
};

// What the runner's checks phase resolves to, as far as this check reads it.
interface ChecksTurn {
  result: string;
  diagnostics: string[];
}

interface NativeCheckEvidence {
  check: string;
  modelInvoked: boolean;
  steps: StepEvidence[];
  ok: boolean;
  worktreePath?: string;
  nestedUnderCheckout?: boolean;
  environment?: { runtimeDirectory: string; checkTmpdir: string; node: string };
  hooks?: string;
  error?: { name?: string; message?: string };
  closeError?: string;
  kept?: string;
}

const root = await realpath(
  await mkdtemp(join(tmpdir(), "factory-native-check-"))
);
const evidence: NativeCheckEvidence = {
  check: "native-worktree-seatbelt",
  modelInvoked: false,
  steps: [],
  ok: false,
};
let runner: SandcastlePhaseRunner | undefined;
try {
  const source = join(root, "app");
  const codexHome = join(root, "codex-home");
  await mkdir(source);
  git(source, "init", "--quiet", "--initial-branch=main");
  await writeFile(
    join(source, "package.json"),
    '{ "name": "probe", "version": "0.0.0", "private": true }\n'
  );
  await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "probe project");
  const head = git(source, "rev-parse", "main");
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  await chmod(codexHome, 0o700);

  const runtimeDirectory = join(root, "runtime");
  const diagnosticsDirectory = join(root, "diagnostics");
  const checkCommand = `node -e "console.log(JSON.stringify({ node: process.version, tmpdir: process.env.TMPDIR }))"`;
  // Typed against what the runner reads (`RunnerSettings["task"]`), not its looser constructor option: a missing
  // `input` here is a type error. The seed branch comes from `input.head` when no run repository is adopted.
  const task: RunnerSettings["task"] = {
    id: "native-check",
    request: "model-free native worktree check",
    input: { head },
  };
  runner = new SandcastlePhaseRunner({
    task,
    repositoryPath: source,
    branch: "factory/native-check",
    model: "gpt-6-luna",
    codexHome,
    checks: [checkCommand],
    diagnosticsDirectory,
    cacheDirectory: join(root, "cache"),
    runtimeDirectory,
  });

  await runner.open(undefined, head);
  evidence.worktreePath = (runner.sandbox as SandboxWithWorktree).worktreePath;
  evidence.nestedUnderCheckout = (
    runner.sandbox as SandboxWithWorktree
  ).worktreePath.startsWith(`${source}/.sandcastle/worktrees/`);
  const record = async (name: string, command: string) => {
    const result = await runner!.sandbox!.exec(command);
    evidence.steps.push({
      name,
      command,
      exitCode: result.exitCode,
      stdout: result.stdout.trim(),
      stderr: (result as typeof result & { stderr: string }).stderr.trim(),
    });
    return result;
  };
  const access = await record(
    "checkout access",
    "pwd && cat package.json && git rev-parse HEAD"
  );
  const versions = await record("tools", "which node && node --version");
  const checks = await (
    runner as SandcastlePhaseRunner & {
      run(
        phase: "checks",
        context: Omit<PhaseContext, "observation" | "recordSourceGitNotes">
      ): Promise<ChecksTurn>;
    }
  ).run("checks", {
    checkAttempt: 1,
    currentHead: head,
  });
  const checkStdout = await readFile(
    join(diagnosticsDirectory, checks.diagnostics[0]!),
    "utf8"
  );
  evidence.steps.push({
    name: "node check (via runner checks phase)",
    command: checkCommand,
    result: checks.result,
    stdout: checkStdout.trim(),
  });
  const reported = JSON.parse(checkStdout.trim().split("\n").at(-1)!) as {
    tmpdir: string;
    node: string;
  };
  evidence.environment = {
    runtimeDirectory,
    checkTmpdir: reported.tmpdir,
    node: reported.node,
  };
  evidence.hooks =
    "not used for setup: Sandcastle 0.14.0 hooks ignore exit codes and timeoutMs and run in parallel, so setup commands run through exec in the model sandbox (task-sandboxes.mjs); this check runs none";
  evidence.ok =
    access.exitCode === 0 &&
    versions.exitCode === 0 &&
    checks.result === "passed" &&
    evidence.nestedUnderCheckout &&
    reported.tmpdir.startsWith(join(runtimeDirectory, "tmp"));
} catch (error) {
  evidence.error = {
    name: (error as Error)?.name,
    message: (error as Error)?.message,
  };
  evidence.ok = false;
} finally {
  await runner?.close().catch((error: Error) => {
    evidence.closeError = error?.message;
  });
  if (!keep) await rm(root, { recursive: true, force: true });
  else evidence.kept = root;
}
const text = `${JSON.stringify(evidence, null, 2)}\n`;
if (outputPath) await writeFile(outputPath, text);
process.stdout.write(text);
process.exitCode = evidence.ok ? 0 : 1;
