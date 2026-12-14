// C1 and C7 (#637): the names of the diagnostic files a run leaves, and how an agent phase numbers its attempts in them,
// driven through the runner's constructor options, `run` and fake sandboxes.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  diagnosticNames,
  fakeSandbox,
  fakeWorktrees,
  phaseContext,
  resultBlock,
  runnerOptions,
  runnerRoot,
  type ExecOptions,
  type FakeSandbox,
  type ModelTurn,
} from "./sandcastle-runner-fakes.ts";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";

const QUESTION = resultBlock({ result: "question", questions: ["Which?"] });
const REVIEWED = resultBlock({ result: "reviewed", summary: "Looked." });

// A model turn that leaves a raw log where Sandcastle would, then answers `stdout`; `resumed` is what a resumed turn
// answers, after leaving its own raw log.
const answering =
  (stdout: string, resumed?: string): ModelTurn =>
  async (options) => {
    await writeFile(options.logging.path, "model output\n");
    const resume = async (
      _prompt: string,
      { logging }: { logging: { path: string } },
    ) => {
      await writeFile(logging.path, "resumed output\n");
      return { stdout: resumed, commits: [], iterations: [] };
    };
    return {
      stdout,
      commits: [],
      iterations: [],
      ...(resumed === undefined ? {} : { resume }),
    };
  };

test("C1: a run with setup, checks that pass, fail and time out, a continuation and a Claude native error leaves exactly these diagnostic files", async (t) => {
  withoutClaudeCodeTmpdir(t);
  const root = await runnerRoot();
  try {
    // Setup passes in the model sandbox and the first checks sandbox, and fails in the second.
    let setups = 0;
    let hung: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      hung = resolve;
    });
    const answer = (command: string, options: ExecOptions) => {
      if (command.includes("npm ci")) {
        setups += 1;
        return setups === 3
          ? { exitCode: 1, stdout: "", stderr: "setup broke" }
          : { exitCode: 0, stdout: "set up", stderr: "" };
      }
      if (command.endsWith(" fail-check"))
        return { exitCode: 1, stdout: "failed", stderr: "why" };
      if (command.endsWith(" slow-check") && setups === 4) {
        options.onLine?.("partial before the deadline");
        hung();
        return new Promise<never>(() => {});
      }
      return undefined;
    };
    const model = fakeSandbox({
      head: root.head,
      answer,
      run: answering("no result block", QUESTION),
    });
    const sandboxes: FakeSandbox[] = [];
    const worktrees = fakeWorktrees((_worktree, sequence) => {
      sandboxes[sequence] ??=
        sequence === 0 ? model : fakeSandbox({ head: root.head, answer });
      return sandboxes[sequence];
    });
    const runner = new SandcastlePhaseRunner(
      runnerOptions(root, worktrees.createWorktreeImpl, {
        runId: "run-1",
        setup: ["npm ci"],
        checks: ["pass-check", "fail-check", "slow-check"],
      }),
    );
    const continuations: unknown[] = [];
    assert.partialDeepStrictEqual(
      await runner.run(
        "implementation",
        phaseContext(root.head, {
          recordContinuation: async (record: unknown) => {
            continuations.push(record);
          },
        }),
      ),
      { result: "question" },
    );
    // One record when the model is resumed, one more once the resumed turn's evidence is kept.
    assert.equal(continuations.length, 2);
    assert.partialDeepStrictEqual(
      await runner.run("checks", phaseContext(root.head, { checkAttempt: 1 })),
      { result: "failed" },
    );
    assert.partialDeepStrictEqual(
      await runner.run("checks", phaseContext(root.head, { checkAttempt: 2 })),
      { result: "failed" },
    );
    // The third attempt's slow check reaches the five-minute deadline.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const timedOut = runner.run(
      "checks",
      phaseContext(root.head, { checkAttempt: 3 }),
    );
    await started;
    t.mock.timers.tick(5 * 60 * 1000);
    await assert.rejects(timedOut, /exceeded its 5-minute limit/);
    t.mock.timers.reset();

    const tokenFile = join(root.root, "token");
    await writeFile(tokenFile, "fake-canary", { mode: 0o600 });
    const claude = new SandcastlePhaseRunner(
      runnerOptions(
        root,
        fakeWorktrees(() =>
          fakeSandbox({
            head: root.head,
            run: async () => {
              throw new Error("native failure text");
            },
          }),
        ).createWorktreeImpl,
        {
          runId: "run-2",
          modelSelection: { provider: "claude", model: "sonnet" },
          codexHome: undefined,
          claudeTokenFile: tokenFile,
        },
      ),
    );
    await assert.rejects(
      claude.run("review", phaseContext(root.head, {})),
      /^Error: Claude invocation failed; /,
    );
    await claude.close();

    const setup = (scope: string, attempt: string) =>
      [".events.jsonl", ".json", ".stderr", ".stdout"].map(
        (suffix) =>
          `runner-test-setup-${scope}-run-run-1-pid-PID-attempt-${attempt}-command-01${suffix}`,
      );
    const checks = (attempt: string, ...names: string[]) =>
      names.map((name) => `check-attempt-${attempt}-${name}`);
    assert.deepEqual(await diagnosticNames(root.diagnostics), [
      ...checks("001", "check-01.stderr", "check-01.stdout"),
      ...checks("001", "check-02.stderr", "check-02.stdout"),
      ...checks("001", "check-03.stderr", "check-03.stdout"),
      // The second attempt's setup failed, so no check ran in it.
      ...checks("003", "check-01.stderr", "check-01.stdout"),
      ...checks("003", "check-02.stderr", "check-02.stdout"),
      ...checks("003", "check-03.error.json", "check-03.stdout"),
      "claude-sessions/",
      "runner-test-implementation-1-continuation.log",
      "runner-test-implementation-1-continuation.raw.log",
      "runner-test-implementation-1.log",
      "runner-test-implementation-1.raw.log",
      "runner-test-implementation-attempt-001-preflight.json",
      "runner-test-review-1-native-error.txt",
      "runner-test-review-attempt-001-preflight.json",
      "runner-test-sandbox-hooks-run-run-1.json",
      "runner-test-sandbox-hooks-run-run-2.json",
      "runner-test-sandcastle-ignore-run-run-1.json",
      "runner-test-sandcastle-ignore-run-run-2.json",
      ...setup("checks", "002"),
      ...setup("checks", "003"),
      ...setup("checks", "004"),
      ...setup("model", "001"),
    ]);
  } finally {
    await root.cleanup();
  }
});

test("C7: agent phases count their attempts per phase, and a phase attempt from the engine overrides the count", async () => {
  const root = await runnerRoot();
  try {
    const model = fakeSandbox({
      head: root.head,
      run: async (options) =>
        answering(options.name === "factory-review" ? REVIEWED : QUESTION)(
          options,
        ),
    });
    const runner = new SandcastlePhaseRunner(
      runnerOptions(root, fakeWorktrees(() => model).createWorktreeImpl),
    );
    for (const [phase, phaseAttempt] of [
      ["implementation", undefined],
      ["review", undefined],
      ["implementation", undefined],
      ["implementation", 5],
      ["implementation", undefined],
      ["review", undefined],
    ] as const)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Phases of one runner run one after another.
      await runner.run(
        phase,
        phaseContext(root.head, phaseAttempt ? { phaseAttempt } : {}),
      );
    await runner.close();
    const attempt = (phase: string, count: number) => [
      `runner-test-${phase}-${count}.log`,
      `runner-test-${phase}-${count}.raw.log`,
    ];
    const preflight = (phase: string, count: string) =>
      `runner-test-${phase}-attempt-${count}-preflight.json`;
    // Implementation: 1, 2, then 5 from the engine, and the count goes on from there; review counts on its own.
    assert.deepEqual(await diagnosticNames(root.diagnostics), [
      ...[1, 2, 5, 6].flatMap((count) => attempt("implementation", count)),
      ...["001", "002", "005", "006"].map((count) =>
        preflight("implementation", count),
      ),
      ...[1, 2].flatMap((count) => attempt("review", count)),
      preflight("review", "001"),
      preflight("review", "002"),
      "runner-test-sandbox-hooks-run-untracked.json",
      "runner-test-sandcastle-ignore-run-untracked.json",
    ]);
  } finally {
    await root.cleanup();
  }
});
