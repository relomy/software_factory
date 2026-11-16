import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runTask } from "../coordinator/engine.mjs";
import { hostGit } from "../coordinator/host-git.mjs";
import { initializeRunRepository } from "../coordinator/run-repository.mjs";
import { checkCommitHooks } from "../coordinator/hook-gate.mjs";
import { SandcastlePhaseRunner } from "../coordinator/sandcastle-runner.mjs";
import { gitChildEnv } from "../coordinator/git-env.mjs";

// Only the first successful head check is faulted. Baseline and later checks are native.
export function induceCheckFailure(runner) {
  let induced = false;
  const calls = [];
  const evidence = [];
  return {
    calls,
    evidence,
    async run(phase, context) {
      const actual = await runner.run(phase, {
        ...context,
        captureEvidence: async (item) => {
          const session = item.promptEvidence?.sessionPath
            ? await readFile(item.promptEvidence.sessionPath, "utf8")
            : null;
          evidence.push({ phase, ...item, session });
          return context.captureEvidence(item);
        },
      });
      calls.push({ phase, head: context.head ?? context.currentHead, actual });
      if (phase === "checks" && !induced && actual.result === "passed") {
        induced = true;
        return {
          result: "failed",
          findings: [
            "check-01 exited with code 1: acceptance fixture requires adding correction.txt containing corrected",
          ],
        };
      }
      return actual;
    },
    close: (...args) => runner.close(...args),
  };
}

export function verifyTask(state, calls) {
  assert.equal(state.status, "human-review");
  assert.equal(state.correctionCycles, 1);
  assert.deepEqual(
    calls.map((x) => x.phase),
    ["implementation", "checks", "checks", "correction", "checks", "review"]
  );
  assert.equal(calls[1].actual.result, "passed");
  assert.equal(calls[2].actual.result, "passed");
  assert.equal(calls[4].actual.result, "passed");
  assert.equal(state.checkAttempts[0].attribution[0].attribution, "introduced");
}

export function describeCleanup(outcome) {
  if (!outcome) return "engine close outcome unobserved";
  return outcome.cleanupError
    ? "engine recorded cleanup failure"
    : "engine close returned under ADR 0008 best effort; descendants unconfirmed";
}

export function taskConfiguration({ task, source, root, token }) {
  const selection = { provider: "claude", model: "claude-haiku-5-5" };
  const checks = ["git diff --check"];
  const setup = [];
  return {
    runner: {
      task,
      repositoryPath: source,
      branch: `factory/${task.id}`,
      model: selection.model,
      modelSelection: selection,
      claudeTokenFile: resolve(token),
      checks,
      setup,
      runtimeDirectory: join(root, "runtime"),
      cacheDirectory: join(root, "cache"),
      diagnosticsDirectory: join(root, "diagnostics"),
    },
    execution: {
      runner: "sandcastle",
      model: selection.model,
      modelSelection: selection,
      branch: `factory/${task.id}`,
      checkCommands: checks,
      setupCommands: setup,
      factoryConfigCommit: null,
    },
  };
}

export function executeTask({ task, runner, root, source, execution, signal }) {
  return runTask(task, runner, join(root, "state"), {
    signal,
    report: { local: true },
    executionConfig: execution,
    initializeRunRepository: ({ startingCommit, taskId, record }) =>
      initializeRunRepository({
        sourcePath: source,
        startingCommit,
        taskId,
        runId: "acceptance",
        taskRef: `refs/heads/factory/${taskId}`,
        directory: join(root, "run-repository"),
        git: hostGit,
        record,
      }),
    hookGate: (range) => checkCommitHooks({ repositoryPath: source, ...range }),
  });
}

async function main() {
  const [token] = process.argv.slice(2);
  if (!token || process.argv.length !== 3 || !token.startsWith("/"))
    throw new Error(
      "Usage: node scripts/claude-task-acceptance.mjs /absolute/private/token-file"
    );
  if (process.platform !== "darwin") throw new Error("macOS Seatbelt required");
  process.umask(0o077);
  const parent = join(homedir(), ".factory-provider-acceptance");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const info = await lstat(parent);
  assert.ok(
    info.isDirectory() &&
      !info.isSymbolicLink() &&
      !(info.mode & 0o077) &&
      info.uid === process.getuid()
  );
  const root = await mkdtemp(join(parent, "task-"));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-C",
        source,
        "-c",
        "user.name=Acceptance",
        "-c",
        "user.email=acceptance@example.invalid",
        ...args,
      ],
      { encoding: "utf8", env: gitChildEnv() }
    ).trim();
  git("init", "--quiet", "--initial-branch=main");
  await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
  await writeFile(
    join(source, "README.md"),
    "Disposable local acceptance repository.\n"
  );
  git("add", ".");
  git("commit", "--quiet", "-m", "test: initialize acceptance");
  const head = git("rev-parse", "HEAD");
  const task = {
    id: "claude-task-acceptance",
    title: "Add greeting",
    request:
      "Add greeting.txt containing hello and commit the change. Do not access credentials or network.",
    input: { head },
  };
  const config = taskConfiguration({ task, source, root, token });
  const selection = config.runner.modelSelection;
  const runner = new SandcastlePhaseRunner(config.runner);
  const wrapped = induceCheckFailure(runner);
  let summary = {
    accepted: false,
    requestedModel: selection,
    deadlineMs: 240000,
    cleanupBoundMs: 30000,
    publication: "disabled; source has no remote",
  };
  let outcome;
  try {
    const state = await executeTask({
      task,
      runner: wrapped,
      root,
      source,
      signal: AbortSignal.timeout(240000),
      execution: config.execution,
    });
    outcome = state;
    summary.status = state.status;
    summary.correctionCycles = state.correctionCycles;
    verifyTask(state, wrapped.calls);
    const correctedFile = execFileSync(
      "git",
      [
        "-C",
        state.runRepository.repositoryPath,
        "show",
        `${state.currentHead}:correction.txt`,
      ],
      { encoding: "utf8", env: gitChildEnv() }
    );
    assert.equal(correctedFile.trim(), "corrected");
    let shellWitness = false;
    for (const phase of ["implementation", "correction", "review"]) {
      const item = wrapped.evidence.find((entry) => entry.phase === phase);
      assert.equal(
        item?.resolvedModel?.status,
        "known",
        `${phase} requires native model identity`
      );
      assert.equal(item.resolvedModel.model, selection.model);
      assert.equal(item.promptEvidence?.form, "native-session");
      assert.ok(
        item.promptEvidence.sessionId && item.promptEvidence.sessionPath
      );
      assert.deepEqual(item.modelSelection, selection);
      const session = item.session
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const toolIds = session
        .flatMap((entry) =>
          Array.isArray(entry.message?.content) ? entry.message.content : []
        )
        .filter((part) => part.type === "tool_use" && part.name === "Bash")
        .map((part) => part.id);
      if (
        session
          .flatMap((entry) =>
            Array.isArray(entry.message?.content) ? entry.message.content : []
          )
          .some(
            (part) =>
              part.type === "tool_result" &&
              !part.is_error &&
              toolIds.includes(part.tool_use_id)
          )
      )
        shellWitness = true;
    }
    assert.ok(shellWitness, "successful native Bash tool result required");
    summary = {
      ...summary,
      accepted: true,
      status: state.status,
      correctionCycles: state.correctionCycles,
      resolvedModels: wrapped.evidence.map(({ phase, resolvedModel }) => ({
        phase,
        resolvedModel,
      })),
      cleanup: "engine close returned; descendant termination unconfirmed",
    };
  } catch (error) {
    summary.failure =
      "Run or validation failed; inspect private state and diagnostics.";
    summary.errorType = error?.name;
    await writeFile(
      join(root, "validation-error.json"),
      JSON.stringify({ name: error?.name, message: error?.message }, null, 2),
      { mode: 0o600 }
    );
    process.exitCode = 1;
  } finally {
    summary.phases = wrapped.calls.map(({ phase, actual }) => ({
      phase,
      result: actual.result,
    }));
    summary.resolvedModels = wrapped.evidence.map(
      ({ phase, resolvedModel }) => ({
        phase,
        model: resolvedModel?.model ?? null,
        status: resolvedModel?.status ?? null,
      })
    );
    summary.leasePresent = await access(
      join(root, "state", "active-task.lock")
    ).then(
      () => true,
      (error) => {
        if (error.code === "ENOENT") return false;
        throw error;
      }
    );
    summary.cleanup = describeCleanup(outcome);
    await writeFile(
      join(root, "harness.json"),
      JSON.stringify(
        { summary, calls: wrapped.calls, evidence: wrapped.evidence },
        null,
        2
      ),
      { mode: 0o600 }
    );
    console.log(JSON.stringify({ ...summary, privateEvidence: root }, null, 2));
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
