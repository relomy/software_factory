// C6 (#637): the preflight boundary an agent phase leaves after each stage it can fail at, and which error file goes
// beside it, driven through the runner's constructor options, `run` and fake sandboxes.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { allowedModelSelection, DEFAULT_MODELS } from "./model-allowlist.ts";
import {
  asRecord,
  diagnosticNames,
  fakeSandbox,
  fakeWorktrees,
  phaseContext,
  PROVIDERS,
  readJsonRecord,
  runnerOptions,
  runnerRoot,
  TASK_ID,
  type Answer,
  type ModelTurn,
  type Provider,
  type RunnerRoot,
} from "./sandcastle-runner-fakes.ts";

interface Stage {
  // How the phase fails: the model turn, the sandbox's answers, and the runner's provider.
  turn: (root: RunnerRoot, abort: (reason: Error) => void) => ModelTurn;
  answer?: Answer;
  // The providers the stage runs on, in the test's name when there are two; Claude, the default, when unset.
  providers?: readonly Provider[];
  // The error the phase fails with, which depends on the provider where the stage runs on both.
  error: RegExp | Record<Provider, RegExp>;
  // What the boundary records beyond the keys every boundary has.
  keys: string[];
  modelInvoked: boolean;
  sourceGitChange?: RegExp;
  errorFiles: string[] | Record<Provider, string[]>;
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
    providers: ["codex"],
    error: /^Error: codex exited with code 1/,
    keys: ["agentTempDirectory"],
    modelInvoked: true,
    errorFiles: [`${TASK_ID}-implementation-1-model-error.txt`],
  },
  "a failed Claude invocation": {
    turn: () => failing("native failure text"),
    providers: ["claude"],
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
    providers: PROVIDERS,
    error: {
      codex:
        /^Error: Resuming the model after a turn with no valid result failed: resume broke/,
      claude:
        /^Error: Resuming the model after a turn with no valid result failed: Claude invocation failed; /,
    },
    keys: ["agentTempDirectory"],
    modelInvoked: true,
    errorFiles: {
      codex: [`${TASK_ID}-implementation-1-model-error.txt`],
      claude: [`${TASK_ID}-implementation-1-native-error.txt`],
    },
  },
  "an abort during the model turn": {
    turn: (_root, abort) => async () => {
      abort(new Error("operator cancelled"));
      throw new Error("codex was stopped");
    },
    providers: PROVIDERS,
    // Codex's own error is rethrown; Claude's abort ends the phase with the operator's reason.
    error: { codex: /codex was stopped/, claude: /operator cancelled/ },
    keys: ["agentTempDirectory"],
    modelInvoked: true,
    errorFiles: [],
  },
};

const runs = Object.entries(stages).flatMap(([name, stage]) =>
  (stage.providers ?? ["claude"]).map((provider) => ({
    title: `C6: the preflight boundary after ${name}${stage.providers?.length === 2 ? ` (${provider})` : ""}`,
    stage,
    provider,
  })),
);

for (const { title, stage, provider } of runs)
  test(title, async () => {
    const claude = provider === "claude";
    const expected =
      provider === "claude"
        ? allowedModelSelection(DEFAULT_MODELS.review)
        : { provider, model: "gpt-6-luna" };
    const root = await runnerRoot();
    const expectedError =
      stage.error instanceof RegExp ? stage.error : stage.error[provider];
    const expectedFiles = Array.isArray(stage.errorFiles)
      ? stage.errorFiles
      : stage.errorFiles[provider];
    try {
      const controller = new AbortController();
      const model = fakeSandbox({
        head: root.head,
        answer: stage.answer,
        run: stage.turn(root, (reason) => controller.abort(reason)),
      });
      const runner = new SandcastlePhaseRunner(
        runnerOptions(root, fakeWorktrees(() => model).createWorktreeImpl, {
          runId: "run-1",
          provider,
        }),
      );
      await assert.rejects(
        runner.run(
          "implementation",
          phaseContext(root.head, { signal: controller.signal }),
        ),
        (error) => {
          assert.match(String(error), expectedError);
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
        model: expected.model,
        modelSelection: expected,
        sourceRepositoryPath: root.source,
        branch: "factory/runner-test",
        ...(claude ? {} : { authDirectory: root.codexHome }),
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
        expectedFiles,
      );
    } finally {
      await root.cleanup();
    }
  });
