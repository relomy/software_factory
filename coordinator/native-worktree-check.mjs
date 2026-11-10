#!/usr/bin/env node
// Model-free integration check: real Sandcastle createSandbox + real Seatbelt, native named-branch worktree.
// No model, no network writes, no credentials (a dummy task-owned auth.json satisfies the runner's preflight).
// Not part of `node --test coordinator/*.test.mjs`; run: node coordinator/native-worktree-check.mjs [--output <dir>]
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitChildEnv } from "./git-env.mjs";
import { SandcastlePhaseRunner, venvDirectory } from "./sandcastle-runner.mjs";

const argv = process.argv.slice(2);
const outputIndex = argv.indexOf("--output");
const outputPath =
  outputIndex >= 0 ? resolve(argv[outputIndex + 1]) : undefined;
const keep = argv.includes("--keep");
const git = (cwd, ...args) =>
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

const root = await realpath(
  await mkdtemp(join(tmpdir(), "factory-native-check-"))
);
const evidence = {
  check: "native-worktree-seatbelt",
  modelInvoked: false,
  steps: [],
  ok: false,
};
let runner;
try {
  const source = join(root, "app");
  const codexHome = join(root, "codex-home");
  await mkdir(source);
  git(source, "init", "--quiet", "--initial-branch=main");
  await writeFile(
    join(source, "pyproject.toml"),
    '[project]\nname = "probe"\nversion = "0"\nrequires-python = ">=3.9"\ndependencies = []\n\n[tool.uv]\npackage = false\n'
  );
  await writeFile(join(source, ".python-version"), "3.13\n");
  await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "probe project");
  const head = git(source, "rev-parse", "main");
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  await chmod(codexHome, 0o700);

  const runtimeDirectory = join(root, "runtime");
  const diagnosticsDirectory = join(root, "diagnostics");
  const checkCommand = `uv run python -c "import sys, json; print(json.dumps({'executable': sys.executable, 'prefix': sys.prefix}))"`;
  runner = new SandcastlePhaseRunner({
    task: {
      id: "native-check",
      request: "model-free native worktree check",
      input: { head, specRevision: head },
    },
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
  evidence.worktreePath = runner.sandbox.worktreePath;
  evidence.nestedUnderCheckout = runner.sandbox.worktreePath.startsWith(
    `${source}/.sandcastle/worktrees/`
  );
  const record = async (name, command) => {
    const result = await runner.sandbox.exec(command);
    evidence.steps.push({
      name,
      command,
      exitCode: result.exitCode,
      stdout: result.stdout.trim(),
      stderr: result.stderr.trim(),
    });
    return result;
  };
  const access = await record(
    "checkout access",
    "pwd && cat pyproject.toml && cat .python-version && git rev-parse HEAD"
  );
  const versions = await record(
    "tools",
    "which uv && uv --version && which python3.13"
  );
  await runner.prepareCheckEnvironment();
  const venv = venvDirectory(runtimeDirectory);
  const sync = await record("dependency setup", "uv sync");
  const checks = await runner.run("checks", {
    checkAttempt: 1,
    currentHead: head,
  });
  const checkStdout = await readFile(
    join(diagnosticsDirectory, checks.diagnostics[0]),
    "utf8"
  );
  evidence.steps.push({
    name: "uv run interpreter (via runner checks phase)",
    command: checkCommand,
    result: checks.result,
    stdout: checkStdout.trim(),
  });
  const interpreter = JSON.parse(checkStdout.trim().split("\n").at(-1));
  const runtimeIsVenv = await stat(join(runtimeDirectory, "pyvenv.cfg")).then(
    () => true,
    () => false
  );
  const venvExists = await stat(join(venv, "pyvenv.cfg")).then(
    () => true,
    () => false
  );
  const worktreeDotVenv = await stat(
    join(runner.sandbox.worktreePath, ".venv")
  ).then(
    () => true,
    () => false
  );
  evidence.environment = {
    venvDirectory: venv,
    runtimeDirectory,
    runtimeDirectoryIsVenv: runtimeIsVenv,
    venvHasPyvenvCfg: venvExists,
    worktreeHasDotVenv: worktreeDotVenv,
    interpreter,
  };
  evidence.hooks =
    "not used for setup: Sandcastle 0.14.0 hooks ignore exit codes and timeoutMs and run in parallel, so setup commands run through exec in the model sandbox (task-sandboxes.mjs); this check runs none";
  evidence.ok =
    access.exitCode === 0 &&
    versions.exitCode === 0 &&
    sync.exitCode === 0 &&
    checks.result === "passed" &&
    evidence.nestedUnderCheckout &&
    !runtimeIsVenv &&
    venvExists &&
    interpreter.prefix === venv &&
    interpreter.executable.startsWith(`${venv}/`);
} catch (error) {
  evidence.error = { name: error?.name, message: error?.message };
  evidence.ok = false;
} finally {
  await runner?.close().catch((error) => {
    evidence.closeError = error?.message;
  });
  if (!keep) await rm(root, { recursive: true, force: true });
  else evidence.kept = root;
}
const text = `${JSON.stringify(evidence, null, 2)}\n`;
if (outputPath) await writeFile(outputPath, text);
process.stdout.write(text);
process.exitCode = evidence.ok ? 0 : 1;
