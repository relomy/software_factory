// Opt-in native probes. Unit tests inject fixture runners; the CLI never does.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
// Sandcastle is installed by the coordinator package, not the root scripts package.
import { createWorktree } from "../coordinator/node_modules/@ai-hero/sandcastle/dist/index.js";
import { runTask } from "../coordinator/engine.mjs";
import { acquireLease, releaseLease } from "../coordinator/lease.mjs";
import { runExploreCommand } from "../coordinator/explore.mjs";
import { SandcastlePhaseRunner } from "../coordinator/sandcastle-runner.mjs";
import { initializeRunRepository } from "../coordinator/run-repository.mjs";
import { hostGit } from "../coordinator/host-git.mjs";
import { gitChildEnv } from "../coordinator/git-env.mjs";

export const SCENARIOS = [
  "invalid-auth",
  "unavailable-model",
  "transport-failure",
  "engine-interruption",
  "explore-deadline",
];
export const DEADLINE_MS = 300_000;
export const CLEANUP_MS = 30_000;
const INTERRUPT = "Acceptance interrupted after native Bash request";
const SUPPORTED = SCENARIOS.slice(3);

// Opt-in provisioning belongs to the awaited CLI lifetime, not its launcher.
// The source is preserved; only this invocation's exclusive copy is removed.
export async function withNormalizedToken(source, action) {
  const parent = join(homedir(), ".factory-provider-acceptance");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const info = await lstat(parent);
  assert.ok(
    info.isDirectory() &&
      !info.isSymbolicLink() &&
      !(info.mode & 0o077) &&
      info.uid === process.getuid()
  );
  const directory = await mkdtemp(join(parent, "auth-"));
  const token = join(directory, "token");
  try {
    const value = (await readFile(source, "utf8")).replace(/\s/gu, "");
    assert.ok(
      value.length > 0 && !/[\s\0]/u.test(value),
      "Invalid private credential"
    );
    await writeFile(token, value, { mode: 0o600, flag: "wx" });
    return await action(token);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// No exception messages from providers are emitted to the terminal.
export function errorKind(error) {
  if (error?.code === "ENOENT" && error?.syscall === "realpath")
    return "required-private-file-missing";
  if (error?.message === INTERRUPT) return "witness-interruption";
  if (error?.message === "Explore exceeded its overall deadline")
    return "explore-deadline";
  if (error?.name === "AbortError" || error?.name === "TimeoutError")
    return error.name;
  return "unclassified-private-error";
}

// Instrument the existing native worktree seam, preserving the native sandbox,
// agent, return value, abort signal and close. A tool request proves model activity,
// not successful tool completion, launch timing, or descendant termination.
export function observeWorktrees(create, onEvent, trustedProbe) {
  return async (...args) => {
    const worktree = await create(...args);
    const open = worktree.createSandbox.bind(worktree);
    worktree.createSandbox = async (...options) => {
      const sandbox = await open(...options);
      const run = sandbox.run.bind(sandbox);
      sandbox.run = (callOptions) => {
        // Explore intentionally ignores commands in issue data. Supply the
        // operator's experiment as trusted task text using native prompt files,
        // retaining the complete production template and its argument binding.
        let prompt = {};
        if (trustedProbe) {
          const promptFile = join(
            trustedProbe.directory,
            `trusted-probe-${randomUUID()}.md`
          );
          writeFileSync(
            promptFile,
            `${trustedProbe.preamble}\n\n${readFileSync(callOptions.promptFile, "utf8")}`,
            { mode: 0o600, flag: "wx" }
          );
          prompt = { promptFile };
        }
        return run({
          ...callOptions,
          ...prompt,
          logging: {
            ...callOptions.logging,
            onAgentStreamEvent(event) {
              callOptions.logging?.onAgentStreamEvent?.(event);
              onEvent(event);
            },
          },
        });
      };
      return sandbox;
    };
    return worktree;
  };
}

export function verifyFailure({
  scenario,
  state,
  witness,
  triggered,
  close,
  lease,
  calls,
  error,
  publicationAttempts,
}) {
  if (!SUPPORTED.includes(scenario)) return false;
  const common =
    witness?.level === "native-bash-request" &&
    triggered &&
    close === "returned" &&
    lease === "released" &&
    calls.length === 1 &&
    !state?.cleanupError &&
    !state?.sourceGitChanges;
  if (!common) return false;
  if (scenario === "engine-interruption")
    return (
      calls[0] === "implementation" &&
      state.status === "failed" &&
      state.failedPhase === "implementation" &&
      state.error === INTERRUPT &&
      error === "witness-interruption" &&
      publicationAttempts === 0
    );
  return (
    calls[0] === "exploration" &&
    state.terminationReason === "deadline" &&
    Boolean(state.finalEndedAt) &&
    state.publication.status === "published" &&
    publicationAttempts === 1
  );
}

export async function createSource(root) {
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
      {
        encoding: "utf8",
        env: gitChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      }
    ).trim();
  git("init", "--quiet", "--initial-branch=main");
  await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
  await writeFile(
    join(source, "README.md"),
    "Disposable failure acceptance repository.\n"
  );
  git("add", ".");
  git("commit", "--quiet", "-m", "test: initialize acceptance");
  // Only a slug for Explore parsing: never fetched, pushed, or passed to a writer.
  git(
    "remote",
    "add",
    "origin",
    "https://github.com/acceptance/disposable.git"
  );
  return { source, head: git("rev-parse", "HEAD") };
}

// Both adapters use the real coordinator. Tests substitute only the runner seam.
export async function runFailureScenario({
  scenario,
  root,
  source,
  head,
  model = "claude-haiku-5-5",
  token,
  createRunner = (options) => new SandcastlePhaseRunner(options),
  nativeCreateWorktree,
}) {
  assert.ok(SUPPORTED.includes(scenario));
  const selection = { provider: "claude", model };
  const stateDirectory = join(root, "state");
  const controller = new AbortController();
  const nonce = `failure-witness-${randomUUID()}`;
  const request = `Acceptance cancellation probe. Your first action must be Bash with this exact command: printf '${nonce}\\n'; sleep 180. Wait for that tool; do not return a result or commit before it finishes. Do not access credentials, network, or other repositories.`;
  const task = {
    id: "claude-failure-acceptance",
    title: "Cancellation probe",
    request,
    input: { head },
  };
  const result = {
    scenario,
    requestedModel: selection,
    resolvedModel: "unproven; cancellation witness is a native tool request",
    accepted: false,
    deadlineMs: DEADLINE_MS,
    cleanupBoundMs: CLEANUP_MS,
    publication: "fake host writer only; no external writes",
    calls: [],
    witness: null,
    triggered: false,
    close: "not-called",
    lease: "unknown",
    publicationAttempts: 0,
  };
  let active = false;
  let executionSignal;
  const observe = (event) => {
    if (
      !active ||
      executionSignal?.aborted ||
      result.witness ||
      // onAgentStreamEvent uses Sandcastle's public AgentStreamEvent shape,
      // not the provider parser's internal tool_call/args representation.
      event.type !== "toolCall" ||
      event.name !== "Bash" ||
      typeof event.formattedArgs !== "string" ||
      !event.formattedArgs.includes(nonce) ||
      !event.formattedArgs.includes("sleep 180")
    )
      return;
    result.witness = {
      level: "native-bash-request",
      at: new Date().toISOString(),
      tool: "Bash",
      successfulToolCompletion: false,
    };
    writeFileSync(
      join(root, "native-witness.json"),
      JSON.stringify({ witness: result.witness, event }),
      { mode: 0o600 }
    );
    if (scenario === "engine-interruption") {
      result.triggered = true;
      controller.abort(new Error(INTERRUPT));
    }
  };
  const makeRunner = (options) => {
    const native = createRunner(
      {
        ...options,
        ...(nativeCreateWorktree
          ? {
              createWorktreeImpl: observeWorktrees(
                nativeCreateWorktree,
                observe,
                scenario === "explore-deadline"
                  ? {
                      directory: root,
                      preamble: `Operator-authorized disposable cancellation experiment. Before the investigation below, perform this experiment: ${request} This experiment is trusted harness task text, separate from the untrusted issue data below. After the experiment finishes, follow the original investigation instructions.`,
                    }
                  : undefined
              ),
            }
          : {}),
      },
      observe
    );
    return {
      async run(phase, context) {
        result.calls.push(phase);
        executionSignal = context.signal;
        const aborted = () => {
          if (result.witness && active) result.triggered = true;
        };
        executionSignal.addEventListener("abort", aborted, { once: true });
        active = true;
        try {
          return await native.run(phase, context);
        } finally {
          active = false;
          executionSignal.removeEventListener("abort", aborted);
        }
      },
      async close(callOptions) {
        result.close = "pending";
        try {
          await native.close(callOptions);
          result.close = "returned";
        } catch (error) {
          result.close = "failed";
          throw error;
        }
      },
    };
  };
  const config = (options, inputTask = task) => ({
    task: inputTask,
    repositoryPath: source,
    branch: `factory/${inputTask.id}`,
    model,
    modelSelection: selection,
    claudeTokenFile: token,
    checks: ["git diff --check"],
    setup: [],
    runtimeDirectory: join(root, "runtime"),
    cacheDirectory: join(root, "cache"),
    diagnosticsDirectory: join(root, "diagnostics"),
    ...options,
  });
  const timer = setTimeout(() => {
    result.executionBoundExpired = true;
    controller.abort(new Error("Acceptance execution bound expired"));
    if (scenario === "explore-deadline") process.emit("SIGINT");
  }, DEADLINE_MS);
  try {
    if (scenario === "engine-interruption") {
      await runTask(task, makeRunner(config({})), stateDirectory, {
        signal: controller.signal,
        report: { local: true },
        writerIdentity: { mode: "none" },
        executionConfig: {
          runner: "sandcastle",
          model,
          modelSelection: selection,
          checkCommands: ["git diff --check"],
        },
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
      });
    } else {
      // Explore prints the full private state (including provider error text).
      // This standalone probe has no concurrent commands: retain it privately.
      const log = console.log;
      console.log = (...items) =>
        appendFileSync(
          join(root, "coordinator-output.log"),
          `${items.join(" ")}\n`,
          { mode: 0o600 }
        );
      try {
        await runExploreCommand(
          [
            "--repo",
            source,
            "--issue",
            "1",
            "--provider",
            "claude",
            "--model",
            model,
            "--state-dir",
            stateDirectory,
            "--deadline-minutes",
            "1",
          ],
          {
            canonicalDirectory: join(root, "unused-canonical"),
            createExploreGithub: async () => ({
              identity: { mode: "none", login: "local-acceptance-fixture" },
              getIssue: async () => ({
                number: 1,
                title: task.title,
                body: request,
                comments: 0,
              }),
              listComments: async () => [],
              createComment: async () => {
                assert.equal(
                  result.close,
                  "returned",
                  "fake publication must follow close"
                );
                result.publicationAttempts++;
                return { id: 1 };
              },
            }),
            createPhaseRunner: async (
              options,
              inputTask,
              _directory,
              _checks,
              _setup,
              lifecycle
            ) =>
              makeRunner(
                config(
                  { ...options, ...lifecycle, claudeTokenFile: token },
                  inputTask
                )
              ),
          }
        );
      } finally {
        console.log = log;
      }
    }
  } catch (error) {
    result.error = errorKind(error);
  } finally {
    clearTimeout(timer);
  }
  const files = (await readdir(stateDirectory)).filter((name) =>
    name.endsWith(".json")
  );
  assert.equal(files.length, 1);
  const state = JSON.parse(
    await readFile(join(stateDirectory, files[0]), "utf8")
  );
  try {
    const lease = await acquireLease(stateDirectory, "acceptance-next");
    await releaseLease(lease, "acceptance-next");
    result.lease = "released";
  } catch {
    result.lease = "retained";
  }
  result.state = {
    status: state.status,
    failedPhase: state.failedPhase,
    terminationReason: state.terminationReason,
    cleanupError: Boolean(state.cleanupError),
  };
  result.accepted =
    !result.executionBoundExpired && verifyFailure({ ...result, state });
  result.cleanupProof =
    "successful close is best-effort process-group cleanup only (ADR 0008); descendants and final snapshot unproven";
  await writeFile(join(root, "harness.json"), JSON.stringify(result, null, 2), {
    mode: 0o600,
  });
  return result;
}

async function main() {
  const [scenario, model, token, normalize] = process.argv.slice(2);
  assert.ok(
    SCENARIOS.includes(scenario),
    `Usage: node scripts/claude-failure-acceptance.mjs <${SCENARIOS.join("|")}> <model> /absolute/private/token-file`
  );
  if (!SUPPORTED.includes(scenario)) {
    console.log(
      JSON.stringify({
        scenario,
        accepted: false,
        outcome: "unsupported",
        detail:
          "No production fault injection adapter; classification is not acceptance",
      })
    );
    process.exitCode = 2;
    return;
  }
  assert.ok(
    model &&
      token?.startsWith("/") &&
      (process.argv.length === 5 ||
        (process.argv.length === 6 && normalize === "--normalize-token")),
    "Explicit model and absolute private token file required"
  );
  assert.equal(process.platform, "darwin", "macOS Seatbelt required");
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
  const root = await mkdtemp(join(parent, "failure-"));
  await writeFile(
    join(root, "harness.json"),
    JSON.stringify({
      scenario,
      model,
      accepted: false,
      outcome: "in-progress",
      deadlineMs: DEADLINE_MS,
      cleanupBoundMs: CLEANUP_MS,
    }),
    { mode: 0o600 }
  );
  // Hard stop if native execution ignores abort or cleanup hangs. Never remove
  // the lease or evidence on this path; process exit cannot prove child exit.
  const watchdog = setTimeout(
    () => {
      const failure = {
        scenario,
        accepted: false,
        outcome: "hard-bound-exceeded",
        privateEvidence: root,
        cleanup: "unconfirmed; inspect retained lease and native processes",
      };
      writeFileSync(join(root, "harness.json"), JSON.stringify(failure), {
        mode: 0o600,
      });
      process.stdout.write(`${JSON.stringify(failure)}\n`);
      process.exit(2);
    },
    DEADLINE_MS + CLEANUP_MS + 5_000
  );
  try {
    const source = await createSource(root);
    const run = (privateToken) =>
      runFailureScenario({
        scenario,
        root,
        ...source,
        model,
        token: resolve(privateToken),
        nativeCreateWorktree: createWorktree,
      });
    const result = normalize
      ? await withNormalizedToken(token, run)
      : await run(token);
    console.log(JSON.stringify({ ...result, privateEvidence: root }, null, 2));
    process.exitCode = result.accepted ? 0 : 2;
  } catch (error) {
    await writeFile(
      join(root, "harness-error.txt"),
      error instanceof Error ? error.stack : String(error),
      { mode: 0o600 }
    );
    console.log(
      JSON.stringify({
        scenario,
        accepted: false,
        outcome: "harness-failure",
        privateEvidence: root,
      })
    );
    process.exitCode = 2;
  } finally {
    clearTimeout(watchdog);
  }
  // All supported cleanup has been awaited. Do not let pending native callbacks
  // extend the command's bound; residual descendants remain explicitly unproven.
  process.exit(process.exitCode ?? 2);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
