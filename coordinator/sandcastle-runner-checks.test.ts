// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  diagnosticNames,
  fakeSandbox,
  fakeWorktrees,
  runnerOptions,
  runnerRoot,
  type Answer,
  type FakeSandbox,
  type PhaseContext,
  type RunnerOptions,
} from "./sandcastle-runner-fakes.ts";

interface ChecksRunnerOptions {
  head?: string;
  extra?: Partial<RunnerOptions>;
}

interface CheckError extends Error {
  diagnostics: string[];
}

type ChecksResult =
  | { result: "passed"; diagnostics: string[] }
  | { result: "failed"; diagnostics: string[]; findings: string[] };

// A runner whose checks (`npm test`) run in fake sandboxes that `check` answers; the sandboxes report `head`.
async function checksRunner(
  check: Answer,
  { head, extra = {} }: ChecksRunnerOptions = {},
) {
  const root = await runnerRoot();
  const answer: Answer = (command, options) =>
    command.endsWith(" npm test") ? check(command, options) : undefined;
  const sandboxes: { worktree: number; sandbox: FakeSandbox }[] = [];
  const worktrees = fakeWorktrees((worktree) => {
    const sandbox = fakeSandbox({ head: head ?? root.head, answer });
    sandboxes.push({ worktree, sandbox });
    return sandbox;
  });
  const runner = new SandcastlePhaseRunner(
    runnerOptions(root, worktrees.createWorktreeImpl, {
      checks: ["npm test"],
      ...extra,
    }),
  ) as SandcastlePhaseRunner & {
    run(
      phase: "checks",
      context: Omit<PhaseContext, "observation" | "recordSourceGitNotes">,
    ): Promise<ChecksResult>;
  };
  const diagnostic = (name: string) =>
    readFile(join(root.diagnostics, name), "utf8");
  return { root, runner, worktrees, sandboxes, diagnostic };
}

test("each deterministic check attempt writes distinct diagnostic files", async () => {
  const { root, runner } = await checksRunner(() => ({
    exitCode: 0,
    stdout: "passed",
    stderr: "",
  }));
  try {
    const first = await runner.run("checks", { checkAttempt: 1 });
    const second = await runner.run("checks", { checkAttempt: 2 });

    assert.deepEqual(first.diagnostics, [
      "check-attempt-001-check-01.stdout",
      "check-attempt-001-check-01.stderr",
    ]);
    assert.deepEqual(second.diagnostics, [
      "check-attempt-002-check-01.stdout",
      "check-attempt-002-check-01.stderr",
    ]);
    const written = (await diagnosticNames(root.diagnostics)).filter((name) =>
      name.startsWith("check-"),
    );
    assert.equal(new Set(written).size, 4);
  } finally {
    await runner.close();
    await root.cleanup();
  }
});

test("each check runs under a 5-minute limit", async (t) => {
  let started: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const { root, runner, sandboxes } = await checksRunner(() => {
    started();
    return new Promise(() => {});
  });
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const checks = runner.run("checks", { checkAttempt: 1 });
    checks.catch(() => {});
    await running;
    const sandbox = sandboxes.at(-1)!.sandbox;
    // Observe when cleanup starts. Its filesystem work can finish later.
    t.mock.timers.tick(5 * 60 * 1000 - 1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      sandbox.closes,
      0,
      "the check still runs just before 5 minutes",
    );
    t.mock.timers.tick(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sandbox.closes, 1, "the check is stopped at 5 minutes");
    await assert.rejects(checks, /exceeded its 5-minute limit/);
  } finally {
    t.mock.timers.reset();
    await runner.close().catch(() => {});
    await root.cleanup();
  }
});

test("a check that times out inside a pull request review's fix check stops only its own sandbox, so the review's sandbox still answers", async () => {
  const { root, runner, sandboxes } = await checksRunner(
    () => new Promise(() => {}),
    { extra: { commandTimeoutMs: 5 } },
  );
  try {
    await assert.rejects(
      runner.run("checks", {
        checkAttempt: 1,
        keepWorkspaceOnTimeout: true,
      }),
      /exceeded its 5 ms limit/,
    );
    const [model, checks] = sandboxes.map(({ sandbox }) => sandbox);
    assert.equal(model!.closes, 0, "the review's sandbox stays open");
    assert.equal(checks!.closes, 1, "the check is stopped");
    assert.equal(await runner.readHead(), root.head);
  } finally {
    await runner.close().catch(() => {});
    await root.cleanup();
  }
});

test("timed out checks retain streamed stdout while the sandbox closes", async () => {
  const { root, runner, sandboxes, diagnostic } = await checksRunner(
    (_command, { onLine }) => {
      onLine!("partial output before timeout");
      return new Promise(() => {});
    },
    { head: "b".repeat(40), extra: { commandTimeoutMs: 5 } },
  );
  try {
    await assert.rejects(
      runner.run("checks", { checkAttempt: 2, currentHead: "b".repeat(40) }),
      (error) => {
        assert.deepEqual((error as CheckError).diagnostics, [
          "check-attempt-002-check-01.stdout",
          "check-attempt-002-check-01.error.json",
        ]);
        assert.match((error as CheckError).message, /exceeded its 5 ms limit/);
        return true;
      },
    );
    assert.ok(sandboxes.every(({ sandbox }) => sandbox.closes === 1));
    assert.equal(
      await diagnostic("check-attempt-002-check-01.stdout"),
      "partial output before timeout",
    );
    assert.deepEqual(
      JSON.parse(await diagnostic("check-attempt-002-check-01.error.json")),
      {
        result: "error",
        head: "b".repeat(40),
        attempt: 2,
        check: "check-01",
        reason: "Deterministic check exceeded its 5 ms limit",
        timedOut: true,
        limitMs: 5,
        command: "npm test",
        skippedChecks: [],
        partialOutput: {
          stdout: "captured",
          stderr: "unavailable",
          stdoutTruncated: false,
        },
      },
    );
  } finally {
    await root.cleanup();
  }
});

test("aborted checks retain reason and write durable diagnostics with the attempt head", async () => {
  const controller = new AbortController();
  const expectedReason = new Error("operator cancelled");
  const { root, runner, diagnostic } = await checksRunner(
    (_command, { onLine }) => {
      onLine!("before cancellation");
      controller.abort(expectedReason);
      return new Promise(() => {});
    },
    { head: "a".repeat(40) },
  );
  try {
    const pending = runner.run("checks", {
      checkAttempt: 3,
      currentHead: "a".repeat(40),
      signal: controller.signal,
    });

    await assert.rejects(pending, (error) => {
      assert.deepEqual((error as CheckError).diagnostics, [
        "check-attempt-003-check-01.stdout",
        "check-attempt-003-check-01.error.json",
      ]);
      return true;
    });
    assert.equal(
      await diagnostic("check-attempt-003-check-01.stdout"),
      "before cancellation",
    );
    assert.deepEqual(
      JSON.parse(await diagnostic("check-attempt-003-check-01.error.json")),
      {
        result: "error",
        head: "a".repeat(40),
        attempt: 3,
        check: "check-01",
        reason: expectedReason.message,
        partialOutput: {
          stdout: "captured",
          stderr: "unavailable",
          stdoutTruncated: false,
        },
      },
    );
  } finally {
    await root.cleanup();
  }
});

test("successful check diagnostics retain complete stdout and stderr", async () => {
  const { root, runner, diagnostic } = await checksRunner(() => ({
    exitCode: 0,
    stdout: "complete stdout",
    stderr: "complete stderr",
  }));
  try {
    const result = await runner.run("checks", { checkAttempt: 4 });

    assert.equal(result.result, "passed");
    assert.deepEqual(result.diagnostics, [
      "check-attempt-004-check-01.stdout",
      "check-attempt-004-check-01.stderr",
    ]);
    assert.equal(await diagnostic(result.diagnostics[0]!), "complete stdout");
    assert.equal(await diagnostic(result.diagnostics[1]!), "complete stderr");
  } finally {
    await runner.close();
    await root.cleanup();
  }
});

test("baseline checks run in a throwaway checks sandbox at the baseline commit, with their own diagnostics", async () => {
  const baselineCommit = "9".repeat(40);
  const { root, runner, worktrees, sandboxes } = await checksRunner(() => ({
    exitCode: 1,
    stdout: "out",
    stderr: "err",
  }));
  try {
    const result = await runner.run("checks", {
      baseline: true,
      head: baselineCommit,
      checkAttempt: 2,
    });

    assert.equal(result.result, "failed");
    assert.match(result.findings[0]!, /^check-01 exited with code 1/);
    // The task worktree's model sandbox, then a worktree of its own at the baseline commit for the checks.
    assert.deepEqual(
      worktrees.created.map(({ branch, baseBranch }) => [branch, baseBranch]),
      [
        ["factory/runner-test", root.head],
        ["factory/runner-test-baseline", baselineCommit],
      ],
    );
    const [model, baseline] = sandboxes as [
      (typeof sandboxes)[number],
      (typeof sandboxes)[number],
    ];
    assert.equal(baseline.worktree, 1);
    // The baseline sandbox prepares the check temp root, then runs the check.
    assert.equal(baseline.sandbox.received.length, 3);
    assert.match(baseline.sandbox.received[0]!, /^mkdir -p '/);
    assert.match(baseline.sandbox.received[1]!, /^chmod 700 '/);
    assert.match(baseline.sandbox.received[2]!, /^TMPDIR='[^']+' npm test$/);
    assert.ok(
      model.sandbox.received.every((command) => !/npm test/.test(command)),
    );
    assert.deepEqual(result.diagnostics, [
      "check-baseline-attempt-002-check-01.stdout",
      "check-baseline-attempt-002-check-01.stderr",
    ]);
  } finally {
    await runner.close();
    await root.cleanup();
  }
});

const failedCheck =
  (stdout: string, stderr = "") =>
  () => ({
    exitCode: 1,
    stdout,
    stderr,
  });

test("a failed check with short output keeps it whole with no marker", async () => {
  const { root, runner } = await checksRunner(failedCheck("x".repeat(3990)));
  try {
    const result = await runner.run("checks", { checkAttempt: 1 });

    assert.equal(result.result, "failed");
    assert.deepEqual(result.findings, [
      `check-01 exited with code 1\n${"x".repeat(3990)}`,
    ]);
  } finally {
    await runner.close();
    await root.cleanup();
  }
});

test("a failed check with no output reads as before", async () => {
  const { root, runner } = await checksRunner(failedCheck(""));
  try {
    const result = await runner.run("checks", { checkAttempt: 1 });

    assert.equal(result.result, "failed");
    assert.deepEqual(result.findings, ["check-01 exited with code 1"]);
  } finally {
    await runner.close();
    await root.cleanup();
  }
});

test("a failed check with stderr-only output keeps it", async () => {
  const { root, runner } = await checksRunner(failedCheck("", "boom"));
  try {
    const result = await runner.run("checks", { checkAttempt: 1 });

    assert.equal(result.result, "failed");
    assert.deepEqual(result.findings, ["check-01 exited with code 1\nboom"]);
  } finally {
    await runner.close();
    await root.cleanup();
  }
});

test("a failed check with long output keeps its start and end, marks the cut and saves the full output", async () => {
  const banners = "> pkg@1.0.0 lint\n> ts-standard\n";
  const diagnosticStart =
    "src/a.ts:1:1 error ts-standard/max-llm-tokens: file is too long\n";
  const body = Array.from(
    { length: 1000 },
    (_, line) => `const value${line} = ${line};`,
  ).join("\n");
  const stdout = `${banners}${diagnosticStart}${body}\nSummary: 1 problem`;
  const { root, runner, diagnostic } = await checksRunner(failedCheck(stdout));
  try {
    const result = await runner.run("checks", { checkAttempt: 1 });
    assert.equal(result.result, "failed");
    const [finding] = result.findings;

    assert.ok(finding!.startsWith("check-01 exited with code 1\n"));
    assert.ok(
      finding!.includes("ts-standard/max-llm-tokens: file is too long"),
    );
    assert.ok(finding!.endsWith("Summary: 1 problem"));
    assert.equal(finding!.match(/characters cut/g)?.length, 1);
    assert.ok(finding!.length < 4300);
    const cut = Number(/(\d+) characters cut/.exec(finding!)![1]);
    assert.ok(cut > 15000);
    assert.ok(finding!.split("\n").every((line) => line.length < 100));
    assert.equal(await diagnostic(result.diagnostics[0]!), stdout);
  } finally {
    await runner.close();
    await root.cleanup();
  }
});

test("a failed check with long output of emoji keeps the finding well formed", async () => {
  const stdout = `a${"😀".repeat(3000)}`;
  const { root, runner } = await checksRunner(failedCheck(stdout));
  try {
    const result = await runner.run("checks", { checkAttempt: 1 });
    assert.equal(result.result, "failed");
    const [finding] = result.findings;

    assert.ok(finding!.isWellFormed());
    assert.equal(finding!.match(/characters cut/g)?.length, 1);
  } finally {
    await runner.close();
    await root.cleanup();
  }
});
