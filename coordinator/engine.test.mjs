import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";
import { buildRunReport } from "./report.mjs";

const task = {
  id: "pilot-task",
  title: "Pilot request",
  request: "Unify the loader behavior.",
  input: {
    head: "1".repeat(40),
  },
};
const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
const implemented = (head, extra = {}) => ({
  result: "implemented",
  head,
  prTitle: "feat: update behavior",
  prBody:
    "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
  ...extra,
});

// A fresh run corrects an introduced check failure, so a saved checks-failed state with its correction budget
// unspent (what --resume-checks continues) comes from an operator abort at the failing check.
function abortedAtFailingChecks() {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    failingChecks: (result) => {
      controller.abort();
      return result;
    },
  };
}

test("a phase failure records the failing phase and error in the run state", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-failed-phase-test-")
  );
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase) {
            if (phase === "readiness") return { result: "ready" };
            throw new Error(
              'Agent sandbox preflight probe "git status" failed'
            );
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /preflight probe/
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.equal(saved.status, "failed");
    assert.equal(saved.failedPhase, "implementation");
    assert.match(saved.error, /preflight probe "git status" failed/);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a source git change ends the run failed with the diff in state and report", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-source-git-test-")
  );
  const changes = ["refs/heads/main: aaa -> bbb", 'HEAD: "x" -> "y"'];
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase) {
            if (phase === "readiness") return { result: "ready" };
            throw Object.assign(new Error("source git data changed"), {
              sourceGitChanges: changes,
            });
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /source git data changed/
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.equal(saved.status, "failed");
    assert.deepEqual(saved.sourceGitChanges, changes);
    assert.match(
      buildRunReport(saved),
      /Source repository git changes[\s\S]*- refs\/heads\/main: aaa -> bbb[\s\S]*- HEAD: "x" -> "y"/
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("the Sandcastle ignore outcome is recorded in state", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-sandcastle-ignore-state-")
  );
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase, context) {
            await context.recordSandcastleIgnore({ outcome: "created" });
            throw new Error("later failure");
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /later failure/
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.deepEqual(saved.sandcastleIgnore, { outcome: "created" });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("the sandbox hooks outcome is recorded in state, shown in the report, and an unavailable one is called out", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-sandbox-hooks-state-")
  );
  const outcome = {
    outcome: "unavailable",
    directory: ".husky/_",
    reason: "it does not exist in the source checkout",
  };
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase, context) {
            await context.recordSandboxHooks(outcome);
            throw new Error("later failure");
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /later failure/
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.deepEqual(saved.sandboxHooks, outcome);
    assert.match(
      buildRunReport(saved),
      /Git hooks UNAVAILABLE in the sandbox: \.husky\/_ is configured but it does not exist/
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a continuation the runner recorded is kept on the phase's history entry and shown in the report, whether or not the phase then succeeds", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-continuation-state-")
  );
  const continuation = {
    kind: "missing",
    reason: "Agent output contained no <factory-result> block",
    evidence: [
      "evidence/pilot-task/readiness-attempt-001-a.json",
      "evidence/pilot-task/readiness-attempt-001-b.json",
    ],
  };
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase, context) {
            await context.recordContinuation(continuation);
            if (phase === "readiness") return { result: "ready" };
            throw new Error("later failure");
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /later failure/
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.deepEqual(
      saved.history.map((entry) => [entry.phase, entry.status]),
      [
        ["readiness", "completed"],
        ["implementation", "failed"],
      ]
    );
    for (const entry of saved.history)
      assert.deepEqual(entry.continuation, continuation);
    assert.match(
      buildRunReport(saved),
      /- readiness: completed\n {2}- The model was resumed once after its turn had no <factory-result> block \(Agent output contained no <factory-result> block\)\./
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("informational source git notes are recorded in state and the report without failing the run", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-source-git-notes-test-")
  );
  const note = "refs/remotes/origin/main: aaa -> bbb";
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase, context) {
            if (phase === "readiness") return { result: "ready" };
            await context.recordSourceGitNotes([note]);
            throw new Error("later failure");
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /later failure/
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.deepEqual(saved.sourceGitInformational, [note]);
    assert.equal(saved.sourceGitChanges, undefined);
    assert.match(
      buildRunReport(saved),
      /Remote-tracking refs changed[\s\S]*- refs\/remotes\/origin\/main: aaa -> bbb/
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("readiness-only stops after ready without entering implementation", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-readiness-only-test-")
  );
  const calls = [];
  try {
    const state = await runTask(
      task,
      {
        async run(phase, context) {
          calls.push(phase);
          await context.captureEvidence({
            returnedState: "available",
            returned: { stdout: "ready" },
          });
          return { result: "ready" };
        },
      },
      stateDirectory,
      { coordinatorIdentity, readinessOnly: true }
    );

    assert.equal(state.status, "readiness-complete");
    assert.equal(state.readinessVerdict, "ready");
    assert.deepEqual(calls, ["readiness"]);
    assert.deepEqual(
      state.history.map(({ phase }) => phase),
      ["readiness"]
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("explicit retry repeats only a proven pre-model setup failure and preserves both attempts", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-retry-setup-test-")
  );
  const setupIdentity = {
    runner: "sandcastle",
    model: "gpt-6-luna",
    repositoryPath: "/app",
    branch: "main",
    checkCommands: [],
    readinessOnly: true,
  };
  const retryIdentity = {
    ...setupIdentity,
    authDirectory: "/private/task-auth",
    deadlineMinutes: 15,
  };
  try {
    const setupError = new Error(
      "task clone setup rejected before model invocation"
    );
    setupError.preModelSetupFailure = true;
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            throw setupError;
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          readinessOnly: true,
          executionConfig: setupIdentity,
        }
      ),
      /task clone setup rejected/
    );
    const first = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    const firstEvidence = first.history[0].evidence[0].path;
    assert.deepEqual(first.history[0].failureBoundary, {
      stage: "runner-setup",
      modelInvoked: false,
      retryable: true,
    });

    const calls = [];
    const completed = await runTask(
      task,
      {
        async run(phase, context) {
          calls.push(phase);
          await context.captureEvidence({
            returnedState: "available",
            returned: { stdout: "ready" },
          });
          return { result: "ready" };
        },
      },
      stateDirectory,
      {
        retrySetup: true,
        readinessOnly: true,
        coordinatorIdentity: { ...coordinatorIdentity, commit: "b".repeat(40) },
        executionConfig: retryIdentity,
        intervention: "explicit setup retry",
      }
    );

    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.equal(completed.status, "readiness-complete");
    assert.deepEqual(calls, ["readiness"]);
    assert.equal(saved.history.length, 2);
    assert.equal(saved.history[0].status, "failed");
    assert.equal(saved.history[0].evidence[0].path, firstEvidence);
    assert.equal(saved.history[1].attempt, 2);
    assert.equal(saved.history[1].status, "completed");
    assert.equal(saved.events.at(-1).type, "retry");
    assert.equal(
      saved.events.at(-1).retryExecutionConfig.authDirectory,
      "/private/task-auth"
    );
    assert.equal(saved.coordinatorIdentity.commit, coordinatorIdentity.commit);
    assert.equal(saved.status, "readiness-complete");
    assert.equal(
      saved.history.filter(
        (entry) => entry.phase === "readiness" && entry.status === "completed"
      ).length,
      1
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("setup retry rejects model attempts, completed readiness, changed identity, and unrelated failures", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-retry-denied-test-")
  );
  try {
    const completed = await runTask(
      task,
      {
        async run() {
          return { result: "ready" };
        },
      },
      stateDirectory,
      { coordinatorIdentity, readinessOnly: true }
    );
    assert.equal(completed.status, "readiness-complete");
    let calls = 0;
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            calls += 1;
          },
        },
        stateDirectory,
        {
          retrySetup: true,
          readinessOnly: true,
          coordinatorIdentity,
          executionConfig: { runner: "fixture", checkCommands: [] },
        }
      ),
      /proven to have stopped before model invocation/
    );
    assert.equal(calls, 0);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("setup retry rejects a changed task or execution configuration before invoking a runner", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-retry-identity-test-")
  );
  const setupIdentity = {
    runner: "sandcastle",
    model: "gpt-6-luna",
    repositoryPath: "/app",
    branch: "main",
    checkCommands: [],
    readinessOnly: true,
  };
  const setupError = new Error(
    "branch 'main' is already checked out in worktree"
  );
  setupError.preModelSetupFailure = true;
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            throw setupError;
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          readinessOnly: true,
          executionConfig: setupIdentity,
        }
      ),
      /already checked out/
    );
    let calls = 0;
    await assert.rejects(
      runTask(
        { ...task, request: `${task.request} changed` },
        {
          async run() {
            calls += 1;
          },
        },
        stateDirectory,
        {
          retrySetup: true,
          readinessOnly: true,
          coordinatorIdentity,
          executionConfig: setupIdentity,
        }
      ),
      /same task\/config/
    );
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            calls += 1;
          },
        },
        stateDirectory,
        {
          retrySetup: true,
          readinessOnly: true,
          coordinatorIdentity,
          executionConfig: { ...setupIdentity, branch: "factory/other" },
        }
      ),
      /same task\/config/
    );
    assert.equal(calls, 0);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("setup retry is capped at one explicit retry per task identity", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-retry-cap-test-")
  );
  const setupIdentity = {
    runner: "sandcastle",
    model: "gpt-6-luna",
    repositoryPath: "/app",
    branch: "main",
    checkCommands: [],
    readinessOnly: true,
  };
  let calls = 0;
  const failBeforeModel = async () => {
    calls += 1;
    const error = new Error("setup failed before model invocation");
    error.preModelSetupFailure = true;
    throw error;
  };
  try {
    await assert.rejects(
      runTask(task, { run: failBeforeModel }, stateDirectory, {
        coordinatorIdentity,
        readinessOnly: true,
        executionConfig: setupIdentity,
      })
    );
    await assert.rejects(
      runTask(task, { run: failBeforeModel }, stateDirectory, {
        coordinatorIdentity,
        readinessOnly: true,
        retrySetup: true,
        executionConfig: setupIdentity,
      })
    );
    await assert.rejects(
      runTask(task, { run: failBeforeModel }, stateDirectory, {
        coordinatorIdentity,
        readinessOnly: true,
        retrySetup: true,
        executionConfig: setupIdentity,
      }),
      /same task\/config/
    );
    assert.equal(calls, 2);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("checks-only resume continues the saved head into independent review", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resume-test-"));
  const implementedHead = "3".repeat(40);
  const firstCalls = [];
  const aborted = abortedAtFailingChecks();
  try {
    const failed = await runTask(
      task,
      {
        async run(phase, context) {
          // The starting commit passes, so the failure below is attributed as introduced.
          if (context.baseline) return { result: "passed" };
          firstCalls.push(phase);
          if (phase === "readiness") return { result: "ready" };
          if (phase === "implementation") return implemented(implementedHead);
          await context.captureEvidence({
            returnedState: "available",
            returned: {
              stdout: "attempt one",
              iterations: [{ usage: { inputTokens: 8, outputTokens: 3 } }],
            },
          });
          return aborted.failingChecks({
            result: "failed",
            findings: ["check failed"],
            diagnostics: ["attempt-1.stdout"],
          });
        },
      },
      stateDirectory,
      { coordinatorIdentity, signal: aborted.signal }
    );

    assert.equal(failed.status, "checks-failed");
    assert.deepEqual(firstCalls, ["readiness", "implementation", "checks"]);

    const resumedCalls = [];
    const completed = await runTask(
      task,
      {
        async run(phase, context) {
          resumedCalls.push(phase);
          if (phase === "checks") {
            await context.captureEvidence({
              returnedState: "available",
              returned: {
                stdout: "attempt two",
                iterations: [{ usage: { inputTokens: 9, outputTokens: 4 } }],
              },
            });
            return { result: "passed", diagnostics: ["attempt-2.stdout"] };
          }
          assert.equal(phase, "review");
          return {
            result: "approved",
            reviewedHead: context.currentHead,
          };
        },
      },
      stateDirectory,
      {
        resumeChecks: true,
        coordinatorIdentity,
        intervention: "corrected isolated check path",
      }
    );

    assert.equal(completed.status, "human-review");
    assert.equal(completed.currentHead, implementedHead);
    assert.deepEqual(resumedCalls, ["checks", "review"]);
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.equal(
      saved.history.filter((entry) => entry.phase === "implementation").length,
      1
    );
    assert.equal(saved.reviewedHeads[0].head, implementedHead);
    assert.deepEqual(saved.inputIdentity, {
      head: task.input.head,
      title: task.title,
      request: task.request,
    });
    assert.deepEqual(Object.keys(saved.reviewedHeads[0]).sort(), ["head"]);
    assert.deepEqual(
      saved.checkAttempts.map(({ attempt, result }) => ({ attempt, result })),
      [
        { attempt: 1, result: "failed" },
        { attempt: 2, result: "passed" },
      ]
    );
    assert.deepEqual(
      saved.checkAttempts.map(({ diagnostics }) => diagnostics),
      [["attempt-1.stdout"], ["attempt-2.stdout"]]
    );
    const checkEvidence = saved.history
      .filter((entry) => entry.phase === "checks")
      .map((entry) => entry.evidence[0]);
    assert.equal(checkEvidence.length, 2);
    assert.notEqual(checkEvidence[0].path, checkEvidence[1].path);
    assert.equal(
      JSON.parse(
        await readFile(join(stateDirectory, checkEvidence[1].path), "utf8")
      ).returned.iterations[0].usage.inputTokens,
      9
    );
    assert.deepEqual(
      saved.events.map(({ type }) => type),
      ["task-started", "resume"]
    );
    assert.equal(saved.events[1].intervention, "corrected isolated check path");
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("checks-only resume rejects changed task content even when the Git object id matches", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resume-test-"));
  const aborted = abortedAtFailingChecks();
  try {
    await runTask(
      task,
      {
        async run(phase, context) {
          if (phase === "readiness") return { result: "ready" };
          if (phase === "implementation") return implemented("3".repeat(40));
          if (context.baseline) return { result: "passed" };
          return aborted.failingChecks({
            result: "failed",
            findings: ["check failed"],
          });
        },
      },
      stateDirectory,
      { coordinatorIdentity, signal: aborted.signal }
    );

    let calls = 0;
    await assert.rejects(
      runTask(
        { ...task, request: "A changed request with the same Git revision." },
        {
          async run() {
            calls += 1;
            return { result: "passed" };
          },
        },
        stateDirectory,
        { resumeChecks: true, coordinatorIdentity }
      ),
      /matching task identity/
    );
    assert.equal(calls, 0);
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            calls += 1;
            return { result: "passed" };
          },
        },
        stateDirectory,
        {
          resumeChecks: true,
          coordinatorIdentity: {
            commit: "b".repeat(40),
            dirty: false,
            dirtyDigest: null,
          },
        }
      ),
      /matching task identity/
    );
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            calls += 1;
            return { result: "passed" };
          },
        },
        stateDirectory,
        {
          resumeChecks: true,
          coordinatorIdentity,
          executionConfig: {
            runner: "sandcastle",
            model: "gpt-6-luna",
            checkCommands: ["uv run --locked pytest"],
          },
        }
      ),
      /matching task identity/
    );
    assert.equal(calls, 0);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("normal task completion records pinned identities and a passing check attempt", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-complete-test-")
  );
  const calls = [];
  try {
    const state = await runTask(
      task,
      {
        async run(phase, context) {
          calls.push(phase);
          if (phase === "readiness") return { result: "ready" };
          if (phase === "implementation") return implemented("3".repeat(40));
          if (phase === "checks")
            return {
              result: "passed",
              diagnostics: ["check-attempt-001-check-01.stdout"],
            };
          return {
            result: "approved",
            reviewedHead: context.currentHead,
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity }
    );

    assert.equal(state.status, "human-review");
    assert.deepEqual(calls, [
      "readiness",
      "implementation",
      "checks",
      "review",
    ]);
    assert.deepEqual(state.coordinatorIdentity, coordinatorIdentity);
    assert.equal(state.checkAttempts.length, 1);
    assert.deepEqual(state.checkAttempts[0].diagnostics, [
      "check-attempt-001-check-01.stdout",
    ]);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("phase evidence keeps the full returned object apart from normalized policy results", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-evidence-test-")
  );
  const raw = {
    iterations: [
      {
        sessionId: "session-1",
        usage: {
          inputTokens: 101,
          cacheCreationInputTokens: 5,
          cacheReadInputTokens: 7,
          outputTokens: 13,
        },
        contextWindow: { inputTokens: 126, contextWindow: 200000 },
      },
    ],
    completionSignal: "done",
    stdout: '<factory-result>{"result":"ready"}</factory-result>',
    commits: [{ sha: "c".repeat(40) }],
    branch: "factory/task",
    logFilePath: "/private/logs/run.log",
    futureField: { retained: true },
    absentField: undefined,
    resume: () => {},
  };
  try {
    const state = await runTask(
      task,
      {
        async run(phase, context) {
          if (phase === "readiness") {
            await context.captureEvidence({
              returnedState: "available",
              returned: raw,
            });
            return {
              result: "ready",
              ignoredByPolicy: "still in raw evidence",
            };
          }
          if (phase === "implementation") return implemented("3".repeat(40));
          if (phase === "checks") return { result: "passed" };
          return {
            result: "approved",
            reviewedHead: context.currentHead,
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity }
    );
    const reference = state.history[0].evidence[0];
    assert.equal(
      reference.path.startsWith("evidence/pilot-task/readiness-attempt-001-"),
      true
    );
    const artifact = JSON.parse(
      await readFile(join(stateDirectory, reference.path), "utf8")
    );
    assert.deepEqual(
      artifact.returned.iterations[0].usage,
      raw.iterations[0].usage
    );
    assert.equal(artifact.returned.sessionId, undefined);
    assert.equal(artifact.returned.futureField.retained, true);
    assert.deepEqual(artifact.returned.absentField, { $type: "undefined" });
    assert.deepEqual(artifact.returned.resume, {
      $type: "function",
      name: "resume",
    });
    assert.equal(state.history[0].result.ignoredByPolicy, undefined);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("invalid phase verdict preserves returned evidence and records structured failure with unknown usage", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-invalid-evidence-test-")
  );
  const raw = {
    stdout: "invalid verdict",
    iterations: [{ sessionId: "s-2" }],
    newField: "kept",
  };
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase, context) {
            if (phase === "readiness") {
              await context.captureEvidence({
                returnedState: "available",
                returned: raw,
              });
              return { result: "unexpected" };
            }
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /Unsupported readiness result/
    );
    const state = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    const refs = state.history[0].evidence;
    assert.equal(refs.length, 2);
    const returnedArtifact = JSON.parse(
      await readFile(join(stateDirectory, refs[0].path), "utf8")
    );
    assert.deepEqual(returnedArtifact.returned, raw);
    const failureArtifact = JSON.parse(
      await readFile(join(stateDirectory, refs[1].path), "utf8")
    );
    assert.match(
      failureArtifact.error.fields.message,
      /Unsupported readiness result/
    );
    assert.equal(state.history[0].result, undefined);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("thrown errors retain non-enumerable partial data without inventing usage", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-thrown-evidence-test-")
  );
  const error = new Error("transport stopped");
  Object.defineProperty(error, "partialResult", {
    value: {
      stdout: "partial response",
      iterations: [{ sessionId: "partial-session" }],
    },
  });
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase) {
            if (phase === "readiness") throw error;
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /transport stopped/
    );
    const state = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    const evidence = JSON.parse(
      await readFile(
        join(stateDirectory, state.history[0].evidence[0].path),
        "utf8"
      )
    );
    assert.equal(
      evidence.error.fields.partialResult.stdout,
      "partial response"
    );
    assert.equal(
      evidence.error.fields.partialResult.iterations[0].usage,
      undefined
    );
    assert.equal(
      evidence.error.fields.partialResult.iterations[0].sessionId,
      "partial-session"
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("check errors preserve diagnostic filenames and structured failure metadata", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-check-error-test-")
  );
  const diagnostic = {
    result: "error",
    head: "3".repeat(40),
    attempt: 1,
    check: "check-01",
    reason: "Run aborted",
    partialOutput: {
      stdout: "captured",
      stderr: "unavailable",
      stdoutTruncated: false,
    },
  };
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase) {
            if (phase === "readiness") return { result: "ready" };
            if (phase === "implementation") return implemented(diagnostic.head);
            const error = new Error(diagnostic.reason);
            error.diagnostics = [
              "check-attempt-001-check-01.stdout",
              "check-attempt-001-check-01.error.json",
            ];
            error.checkDiagnostic = diagnostic;
            throw error;
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /Run aborted/
    );

    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.equal(saved.checkAttempts[0].result, "error");
    assert.deepEqual(saved.checkAttempts[0].diagnostics, [
      "check-attempt-001-check-01.stdout",
      "check-attempt-001-check-01.error.json",
    ]);
    assert.deepEqual(saved.checkAttempts[0].diagnostic, diagnostic);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("human question is terminal and preserved as an intervention event", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-question-test-")
  );
  try {
    const state = await runTask(
      task,
      {
        async run(phase) {
          assert.equal(phase, "readiness");
          return {
            result: "question",
            questions: ["Which config file is authoritative?"],
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity }
    );

    assert.equal(state.status, "needs-human");
    assert.deepEqual(state.questions, ["Which config file is authoritative?"]);
    assert.deepEqual(
      state.events.map(({ type, phase }) => ({ type, phase })),
      [
        { type: "task-started", phase: undefined },
        { type: "human-question", phase: "readiness" },
      ]
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("review correction loop stops at two cycles", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-cap-test-"));
  let nextHead = 3;
  const calls = [];
  try {
    const state = await runTask(
      task,
      {
        async run(phase, context) {
          calls.push(phase);
          if (phase === "readiness") return { result: "ready" };
          if (phase === "implementation" || phase === "correction") {
            const head = String(nextHead).repeat(40);
            nextHead += 1;
            return implemented(head);
          }
          if (phase === "checks") return { result: "passed" };
          return {
            result: "blocking",
            findings: ["unresolved requirement failure"],
            reviewedHead: context.currentHead,
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity }
    );

    assert.equal(state.status, "human-review");
    assert.equal(state.correctionCycles, 2);
    assert.equal(calls.filter((phase) => phase === "correction").length, 2);
    assert.deepEqual(calls, [
      "readiness",
      "implementation",
      "checks",
      "review",
      "correction",
      "checks",
      "review",
      "correction",
      "checks",
      "review",
    ]);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("single-active-task lease rejects a concurrent run", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-lease-test-"));
  let markEntered;
  let releaseFirst;
  const entered = new Promise((resolve) => {
    markEntered = resolve;
  });
  const blocked = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  try {
    const firstRun = runTask(
      task,
      {
        async run() {
          markEntered();
          await blocked;
          return { result: "not-ready", reason: "finished" };
        },
      },
      stateDirectory,
      { coordinatorIdentity }
    );
    await entered;
    await assert.rejects(
      runTask(
        { ...task, id: "second-task" },
        {
          async run() {
            throw new Error("must not run");
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /single-active-task lease/
    );
    releaseFirst();
    assert.equal((await firstRun).status, "triage");
  } finally {
    releaseFirst();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("stale lease is preserved and fails closed for explicit inspection", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-stale-lease-test-")
  );
  const lockPath = join(stateDirectory, "active-task.lock");
  const staleLock = JSON.stringify({
    taskId: "old-task",
    pid: 999999,
    token: "retained",
  });
  try {
    await writeFile(lockPath, staleLock, { mode: 0o600 });
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            throw new Error("must not run");
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /task old-task, pid 999999/
    );
    assert.equal(await readFile(lockPath, "utf8"), staleLock);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("checks-only resume applies bounded check corrections before review", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resume-test-"));
  const initialHead = "5".repeat(40);
  const correctedHead = "6".repeat(40);
  const aborted = abortedAtFailingChecks();
  try {
    await runTask(
      task,
      {
        async run(phase, context) {
          if (phase === "readiness") return { result: "ready" };
          if (phase === "implementation") return implemented(initialHead);
          if (context.baseline) return { result: "passed" };
          return aborted.failingChecks({
            result: "failed",
            findings: ["check failed"],
          });
        },
      },
      stateDirectory,
      { coordinatorIdentity, signal: aborted.signal }
    );

    const resumedCalls = [];
    const completed = await runTask(
      task,
      {
        async run(phase, context) {
          if (context.baseline) return { result: "passed" };
          resumedCalls.push(phase);
          if (phase === "checks") {
            return resumedCalls.filter((name) => name === "checks").length === 1
              ? { result: "failed", findings: ["check-01 ruff failed"] }
              : { result: "passed" };
          }
          if (phase === "correction") {
            assert.deepEqual(context.findings, [
              "[introduced] check-01 ruff failed",
            ]);
            return implemented(correctedHead);
          }
          assert.equal(phase, "review");
          return {
            result: "approved",
            reviewedHead: context.currentHead,
          };
        },
      },
      stateDirectory,
      { resumeChecks: true, coordinatorIdentity }
    );

    assert.equal(completed.status, "human-review");
    assert.equal(completed.currentHead, correctedHead);
    assert.equal(completed.correctionCycles, 1);
    assert.deepEqual(resumedCalls, [
      "checks",
      "correction",
      "checks",
      "review",
    ]);
    assert.equal(
      completed.history.some(
        (entry) =>
          entry.phase === "implementation" && entry.status === "completed"
      ),
      true
    );
    assert.equal(
      completed.history.filter((entry) => entry.phase === "implementation")
        .length,
      1
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("checks-only resume stops after two check correction cycles", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resume-test-"));
  const aborted = abortedAtFailingChecks();
  try {
    await runTask(
      task,
      {
        async run(phase, context) {
          if (phase === "readiness") return { result: "ready" };
          if (phase === "implementation") return implemented("7".repeat(40));
          if (context.baseline) return { result: "passed" };
          return aborted.failingChecks({
            result: "failed",
            findings: ["check failed"],
          });
        },
      },
      stateDirectory,
      { coordinatorIdentity, signal: aborted.signal }
    );

    let nextHead = 8;
    const calls = [];
    const state = await runTask(
      task,
      {
        async run(phase, context) {
          if (context.baseline) return { result: "passed" };
          calls.push(phase);
          if (phase === "checks")
            return { result: "failed", findings: ["still failing"] };
          assert.equal(phase, "correction");
          const head = String(nextHead).repeat(40);
          nextHead += 1;
          return implemented(head);
        },
      },
      stateDirectory,
      { resumeChecks: true, coordinatorIdentity }
    );

    assert.equal(state.status, "checks-failed");
    assert.equal(state.correctionCycles, 2);
    assert.deepEqual(calls, [
      "checks",
      "correction",
      "checks",
      "correction",
      "checks",
    ]);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

function hookGateRun({ gate }) {
  return async (stateDirectory) => {
    const calls = [];
    const state = await runTask(
      task,
      {
        async run(phase, context) {
          calls.push(phase);
          if (phase === "readiness") return { result: "ready" };
          if (phase === "implementation")
            return implemented("3".repeat(40), { summary: "Done." });
          if (phase === "checks") return { result: "passed" };
          if (phase === "correction")
            return implemented(
              String(3 + calls.filter((n) => n === "correction").length).repeat(
                40
              )
            );
          return {
            result: "approved",
            reviewedHead: context.currentHead,
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity, hookGate: gate, report: { local: true } }
    );
    return { state, calls };
  };
}

test("the hook gate runs once over the whole range, before review, and records no bypass when clean", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-hook-ok-"));
  const gateCalls = [];
  try {
    const { state, calls } = await hookGateRun({
      async gate(range) {
        gateCalls.push(range);
        return { detected: false, evidence: [] };
      },
    })(stateDirectory);

    assert.equal(state.status, "human-review");
    assert.deepEqual(calls, [
      "readiness",
      "implementation",
      "checks",
      "review",
    ]);
    assert.deepEqual(gateCalls, [
      { base: task.input.head, head: "3".repeat(40) },
    ]);
    assert.deepEqual(state.hookBypass, { detected: false, evidence: [] });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a model commit that edits hook files is flagged in run state and the report without ending the run", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-hook-edit-"));
  const hookChanges = [
    { commit: "3".repeat(40), paths: [".githooks/commit-msg"] },
  ];
  try {
    const { state } = await hookGateRun({
      async gate() {
        return { detected: false, evidence: [], hookChanges };
      },
    })(stateDirectory);

    assert.equal(state.status, "human-review");
    assert.deepEqual(state.hookBypass.hookChanges, hookChanges);
    assert.match(state.report.body, /Hook files changed/);
    assert.match(state.report.body, /\.githooks\/commit-msg/);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a hook bypass that correction cannot fix ends the run needs-human and is recorded and reported", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-hook-bypass-"));
  const evidence = ["3333: commit-msg rejects this commit: bad subject"];
  try {
    const { state, calls } = await hookGateRun({
      async gate() {
        return { detected: true, evidence };
      },
    })(stateDirectory);

    assert.equal(state.status, "needs-human");
    assert.deepEqual(calls, [
      "readiness",
      "implementation",
      "checks",
      "correction",
      "checks",
      "correction",
      "checks",
    ]);
    assert.deepEqual(state.hookBypass, { detected: true, evidence });
    assert.equal(state.correctionCycles, 2);
    assert.match(state.report.body, /hook bypass/i);
    assert.match(state.report.body, /commit-msg rejects this commit/);
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.deepEqual(saved.hookBypass, { detected: true, evidence });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("--no-writers: a reviewer commit leads to final checks on the new head, passing ends human-review with not-published report", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-no-writers-reviewer-test-")
  );
  const implementedHead = "3".repeat(40);
  const reviewerHead = "4".repeat(40);
  const checkedHeads = [];
  const phases = [];
  try {
    const state = await runTask(
      task,
      {
        async run(phase, context) {
          if (context.baseline) return { result: "passed" };
          phases.push(phase);
          if (phase === "readiness") return { result: "ready" };
          if (phase === "implementation") return implemented(implementedHead);
          if (phase === "checks") {
            checkedHeads.push(context.head ?? context.currentHead);
            return { result: "passed" };
          }
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
            head: reviewerHead,
          };
        },
      },
      stateDirectory,
      {
        coordinatorIdentity,
        report: { local: true },
        writerIdentity: { mode: "none" },
      }
    );

    assert.deepEqual(phases, [
      "readiness",
      "implementation",
      "checks",
      "review",
      "checks",
    ]);
    assert.deepEqual(checkedHeads, [implementedHead, reviewerHead]);
    assert.equal(state.status, "human-review");
    assert.equal(state.currentHead, reviewerHead);
    assert.deepEqual(state.reviewedHeads.at(-1), {
      head: implementedHead,
      resultHead: reviewerHead,
    });
    assert.equal(state.report.status, "not-published");
    assert.match(
      state.report.body,
      new RegExp(`- Implementation commit: ${implementedHead}`)
    );
    assert.match(
      state.report.body,
      new RegExp(`- Reviewer commit: ${reviewerHead}`)
    );
    assert.match(
      state.report.body,
      new RegExp(`- Result commit: ${reviewerHead}`)
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("--no-writers: failing final checks after a reviewer commit follow attribution and correction rules", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-no-writers-reviewer-fail-test-")
  );
  const implementedHead = "3".repeat(40);
  const reviewerHead = "4".repeat(40);
  const correctedHead = "5".repeat(40);
  const phases = [];
  try {
    const state = await runTask(
      task,
      {
        async run(phase, context) {
          if (context.baseline) return { result: "passed" };
          phases.push(phase);
          if (phase === "readiness") return { result: "ready" };
          if (phase === "implementation") return implemented(implementedHead);
          if (phase === "checks") {
            return context.head === reviewerHead
              ? { result: "failed", findings: ["lint broke after review"] }
              : { result: "passed" };
          }
          if (phase === "correction") {
            assert.deepEqual(context.findings, [
              "[introduced] lint broke after review",
            ]);
            return implemented(correctedHead);
          }
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
            head: reviewerHead,
          };
        },
      },
      stateDirectory,
      {
        coordinatorIdentity,
        report: { local: true },
        writerIdentity: { mode: "none" },
      }
    );

    assert.deepEqual(phases, [
      "readiness",
      "implementation",
      "checks",
      "review",
      "checks",
      "correction",
      "checks",
    ]);
    assert.equal(state.status, "human-review");
    assert.equal(state.currentHead, correctedHead);
    assert.equal(state.correctionCycles, 1);
    assert.equal(state.report.status, "not-published");
    const commits = state.report.body
      .split("\n")
      .filter((line) => /^- \w+ commit: /.test(line));
    assert.deepEqual(commits.slice(1), [
      `- Implementation commit: ${implementedHead}`,
      `- Reviewer commit: ${reviewerHead}`,
      `- Correction commit: ${correctedHead}`,
      `- Result commit: ${correctedHead}`,
    ]);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a source git change set longer than the preview is stored in full as run evidence, and the state and report keep a preview and a pointer", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-source-git-full-test-")
  );
  const changes = Array.from(
    { length: 25 },
    (_, i) => `packed-refs: + ${String(i).padStart(40, "0")} refs/tags/t${i}`
  );
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase) {
            if (phase === "readiness") return { result: "ready" };
            throw Object.assign(new Error("source git data changed"), {
              sourceGitChanges: changes,
            });
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /source git data changed/
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.deepEqual(saved.sourceGitChanges, changes.slice(0, 10));
    assert.equal(saved.sourceGitDiff.lines, 25);
    const stored = JSON.parse(
      await readFile(join(stateDirectory, saved.sourceGitDiff.path), "utf8")
    );
    assert.deepEqual(stored.changes, changes);
    // The failed phase lists it with its other evidence, which the CLI prints.
    assert.ok(
      saved.history
        .at(-1)
        .evidence.some((item) => item.path === saved.sourceGitDiff.path)
    );
    const report = buildRunReport(saved);
    assert.match(report, /15 more lines/);
    assert.match(report, new RegExp(saved.sourceGitDiff.path));
    assert.doesNotMatch(report, /refs\/tags\/t24/);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
