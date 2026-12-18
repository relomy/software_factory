// C6 (#637): the preflight boundary an agent phase leaves after each stage it can fail at, and which error file goes
// beside it, driven through the runner's constructor options, `run` and fake sandboxes.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";
import {
  asRecord,
  diagnosticNames,
  fakeSandbox,
  fakeWorktrees,
  phaseContext,
  readJsonRecord,
  runnerOptions,
  runnerRoot,
  TASK_ID,
  type Answer,
  type ModelTurn,
  type RunnerOptions,
  type RunnerRoot,
} from "./sandcastle-runner-fakes.ts";

interface Stage {
  // How the phase fails: the model turn, the sandbox's answers, and the runner's provider.
  turn: (root: RunnerRoot, abort: (reason: Error) => void) => ModelTurn;
  answer?: Answer;
  claude?: boolean;
  error: RegExp;
  // What the boundary records beyond the keys every boundary has.
  keys: string[];
  modelInvoked: boolean;
  sourceGitChange?: RegExp;
  errorFiles: string[];
}

const failing = (message: string) => async () => {
  throw new Error(message);
};

const stages: Record<string, Stage> = {
  "a failed probe": {
    turn: () => failing("the model must not run"),
    answer: (command) =>
      / git status --porcelain$/u.test(command)
        ? { exitCode: 1, stdout: "", stderr: "denied" }
        : undefined,
    error: /preflight probe "git status" failed/,
    keys: ["agentTempDirectory"],
    modelInvoked: false,
    errorFiles: [],
  },
  "a failed Codex invocation": {
    turn: () => failing("codex exited with code 1"),
    error: /^Error: codex exited with code 1/,
    keys: ["agentTempDirectory"],
    modelInvoked: true,
    errorFiles: [`${TASK_ID}-implementation-1-model-error.txt`],
  },
  "a failed Claude invocation": {
    turn: () => failing("native failure text"),
    claude: true,
    error: /^Error: Claude invocation failed; /,
    keys: ["agentTempDirectory"],
    modelInvoked: true,
    errorFiles: [`${TASK_ID}-implementation-1-native-error.txt`],
  },
  "a source git guard rejection": {
    turn: (root) => async () => {
      execFileSync("git", ["-C", root.source, "tag", "planted"]);
      return { stdout: "no result block", commits: [], iterations: [] };
    },
    error:
      /changed the source repository's git data \(1 change\).*refs\/tags\/planted/,
    keys: ["agentTempDirectory", "sourceGitChanges"],
    modelInvoked: true,
    sourceGitChange: /^refs\/tags\/planted: created at [0-9a-f]{40}$/,
    errorFiles: [],
  },
  "a failed resume": {
    turn: () => async () => ({
      stdout: "no result block",
      commits: [],
      iterations: [],
      resume: failing("resume broke"),
    }),
    error:
      /^Error: Resuming the model after a turn with no valid result failed: resume broke/,
    keys: ["agentTempDirectory"],
    modelInvoked: true,
    errorFiles: [`${TASK_ID}-implementation-1-model-error.txt`],
  },
  "an abort during the model turn": {
    turn: (_root, abort) => async () => {
      abort(new Error("operator cancelled"));
      throw new Error("codex was stopped");
    },
    error: /codex was stopped/,
    keys: ["agentTempDirectory"],
    modelInvoked: true,
    errorFiles: [],
  },
};

for (const [name, stage] of Object.entries(stages))
  test(`C6: the preflight boundary after ${name}`, async (t) => {
    if (stage.claude) withoutClaudeCodeTmpdir(t);
    const root = await runnerRoot();
    try {
      const controller = new AbortController();
      const model = fakeSandbox({
        head: root.head,
        answer: stage.answer,
        run: stage.turn(root, (reason) => controller.abort(reason)),
      });
      let extra: Partial<RunnerOptions> = {};
      if (stage.claude) {
        const claudeTokenFile = join(root.root, "token");
        await writeFile(claudeTokenFile, "fake-canary", { mode: 0o600 });
        extra = {
          modelSelection: { provider: "claude", model: "sonnet" },
          codexHome: undefined,
          claudeTokenFile,
        };
      }
      const runner = new SandcastlePhaseRunner(
        runnerOptions(root, fakeWorktrees(() => model).createWorktreeImpl, {
          runId: "run-1",
          ...extra,
        }),
      );
      await assert.rejects(
        runner.run(
          "implementation",
          phaseContext(root.head, { signal: controller.signal }),
        ),
        (error) => {
          assert.match(String(error), stage.error);
          return true;
        },
      );
      await runner.close();
      const boundary = await readJsonRecord(
        join(
          root.diagnostics,
          `${TASK_ID}-implementation-attempt-001-preflight.json`,
        ),
      );
      assert.deepEqual(Object.keys(boundary), [
        "invocation",
        "sourceBefore",
        "taskWorktreeBefore",
        "modelInvoked",
        ...stage.keys,
        "sourceAfter",
        "taskWorktreeAfter",
      ]);
      const { coordinatorPid, ...invocation } = asRecord(boundary.invocation);
      assert.equal(coordinatorPid, process.pid);
      assert.deepEqual(invocation, {
        runner: "sandcastle",
        runId: "run-1",
        model: stage.claude ? "sonnet" : "gpt-6-luna",
        modelSelection: stage.claude
          ? { provider: "claude", model: "sonnet" }
          : { provider: "codex", model: "gpt-6-luna" },
        sourceRepositoryPath: root.source,
        branch: "factory/runner-test",
        ...(stage.claude ? {} : { authDirectory: root.codexHome }),
        deadlineMinutes: 15,
        checks: ["true"],
        providerFallback: "none",
      });
      assert.equal(boundary.modelInvoked, stage.modelInvoked);
      assert.deepEqual(boundary.taskWorktreeBefore, {
        head: root.head,
        status: "",
      });
      assert.deepEqual(boundary.taskWorktreeAfter, {
        head: root.head,
        status: "",
      });
      if (stage.sourceGitChange) {
        const changes = boundary.sourceGitChanges;
        assert.ok(Array.isArray(changes) && changes.length === 1);
        assert.match(String(changes[0]), stage.sourceGitChange);
      }
      assert.deepEqual(
        (await diagnosticNames(root.diagnostics)).filter((file) =>
          file.endsWith("-error.txt"),
        ),
        stage.errorFiles,
      );
    } finally {
      await root.cleanup();
    }
  });
