// One failure scenario through the real coordinator: the engine interrupted after a witnessed native Bash request, or
// Explore past its deadline, with the lease, cleanup and fake publication it leaves.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { appendFileSync, writeFileSync } from "node:fs";
import { runTask } from "../../coordinator/engine.ts";
import { acquireLease, releaseLease } from "../../coordinator/lease.ts";
import { runExploreCommand } from "../../coordinator/explore.ts";
import { SandcastlePhaseRunner } from "../../coordinator/sandcastle-runner.ts";
import { initializeRunRepository } from "../../coordinator/run-repository.ts";
import { hostGit } from "../../coordinator/host-git.ts";
import { fields } from "../../coordinator/shape-parsers.ts";
import {
  CLEANUP_MS,
  DEADLINE_MS,
  INTERRUPT,
  SUPPORTED,
  errorKind,
  observeWorktrees,
  verifyFailure,
  type StreamEvent,
} from "./native-probes.ts";
import type {
  AcceptanceTask,
  ConfigOptions,
  FailureResult,
  FailureScenario,
  RunnerOptions,
  SignalledContext,
} from "./scenario-types.ts";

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
}: FailureScenario) {
  assert.ok(SUPPORTED.includes(scenario));
  const selection = { provider: "claude", model };
  const stateDirectory = join(root, "state");
  const controller = new AbortController();
  const nonce = `failure-witness-${randomUUID()}`;
  const request = `Acceptance cancellation probe. Your first action must be Bash with this exact command: printf '${nonce}\\n'; sleep 180. Wait for that tool; do not return a result or commit before it finishes. Do not access credentials, network, or other repositories.`;
  const task: AcceptanceTask = {
    id: "claude-failure-acceptance",
    title: "Cancellation probe",
    request,
    input: { head },
  };
  const result: FailureResult = {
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
  let executionSignal: AbortSignal | undefined;
  const observe = (event: StreamEvent) => {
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
      { mode: 0o600 },
    );
    if (scenario === "engine-interruption") {
      result.triggered = true;
      controller.abort(new Error(INTERRUPT));
    }
  };
  const makeRunner = (options: RunnerOptions) => {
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
                  : undefined,
              ),
            }
          : {}),
      },
      observe,
    );
    return {
      async run(phase: string, context: SignalledContext) {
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
      async close(callOptions?: { discard?: boolean }) {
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
  const config = (
    options: ConfigOptions,
    inputTask: RunnerOptions["task"] = task,
  ): RunnerOptions => ({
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
      console.log = (...items: unknown[]) =>
        appendFileSync(
          join(root, "coordinator-output.log"),
          `${items.join(" ")}\n`,
          { mode: 0o600 },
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
              identity: {
                mode: "gh-fallback",
                login: "local-acceptance-fixture",
              },
              getIssue: async () => ({
                number: 1,
                title: task.title,
                body: request,
                comments: 0,
                user: { login: "local-acceptance-fixture" },
                author_association: "OWNER",
              }),
              listComments: async () => [],
              lockConversation: async () => "locked" as const,
              createIssue: () => {
                throw new Error("an ordinary Explore creates no issue");
              },
              listIssuesCreatedBy: () => {
                throw new Error("an ordinary Explore creates no issue");
              },
              closeIssue: () => {
                throw new Error("an ordinary Explore closes no issue");
              },
              createComment: async () => {
                assert.equal(
                  result.close,
                  "returned",
                  "fake publication must follow close",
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
              lifecycle,
            ) =>
              makeRunner(
                config(
                  { ...options, ...lifecycle, claudeTokenFile: token },
                  inputTask,
                ),
              ),
          },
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
    name.endsWith(".json"),
  );
  const [file] = files;
  assert.ok(files.length === 1 && file !== undefined);
  const saved = await readFile(join(stateDirectory, file), "utf8");
  const state = fields(JSON.parse(saved), "saved state");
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
