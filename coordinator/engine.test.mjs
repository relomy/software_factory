import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { selectedTask } from "./model-selection-fixtures.mjs";
import { runTask } from "./engine.mjs";
import { acquireLease } from "./lease.mjs";
import { task, coordinatorIdentity, implemented } from "./engine-fixtures.mjs";

test("failed cleanup retains enforceable exclusion and its diagnostic", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "factory-cleanup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(
    runTask(
      task,
      {
        async run() {
          return { result: "blocked", blocker: "fixture" };
        },
        async close() {
          throw new Error("termination uncertain");
        },
      },
      directory,
      { coordinatorIdentity }
    ),
    /termination uncertain/
  );
  await assert.rejects(
    acquireLease(directory, "next"),
    /single-active-task lease/
  );
  const lock = JSON.parse(
    await readFile(join(directory, "active-task.lock"), "utf8")
  );
  assert.match(lock.cleanupError, /termination uncertain/);
  const saved = JSON.parse(
    await readFile(join(directory, `${task.id}.json`), "utf8")
  );
  assert.match(saved.cleanupError, /termination uncertain/);
});

test("hanging engine cleanup expires with exclusion retained", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const directory = await mkdtemp(join(tmpdir(), "factory-cleanup-bound-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let entered;
  const closing = new Promise((yes) => {
    entered = yes;
  });
  const running = runTask(
    task,
    {
      async run() {
        return { result: "blocked", blocker: "fixture" };
      },
      close() {
        entered();
        return new Promise(() => {});
      },
    },
    directory,
    { coordinatorIdentity }
  );
  await closing;
  t.mock.timers.tick(30_000);
  await assert.rejects(running, /termination is unconfirmed/);
  await assert.rejects(
    acquireLease(directory, "next"),
    /single-active-task lease/
  );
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
    assert.deepEqual(calls, ["implementation", "checks", "review"]);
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
    stdout: '<factory-result>{"result":"implemented"}</factory-result>',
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
          if (phase === "implementation") {
            await context.captureEvidence({
              returnedState: "available",
              returned: raw,
            });
            return {
              ...implemented("3".repeat(40)),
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
      reference.path.startsWith(
        "evidence/pilot-task/implementation-attempt-001-"
      ),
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
            if (phase === "implementation") {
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
      /Unsupported implementation result/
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
      /Unsupported implementation result/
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
            if (phase === "implementation") throw error;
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
          assert.equal(phase, "implementation");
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
        { type: "human-question", phase: "implementation" },
      ]
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

for (const provider of ["codex", "claude"])
  test(`${provider}: review correction loop stops at two cycles`, async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "factory-cap-test-"));
    let nextHead = 3;
    const calls = [];
    try {
      const state = await selectedTask(
        provider,
        task,
        {
          async run(phase, context) {
            calls.push(phase);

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
          return { result: "question", questions: ["Finished?"] };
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
    assert.equal((await firstRun).status, "needs-human");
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

function hookGateRun({ gate }) {
  return async (stateDirectory) => {
    const calls = [];
    const state = await runTask(
      task,
      {
        async run(phase, context) {
          calls.push(phase);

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
    assert.deepEqual(calls, ["implementation", "checks", "review"]);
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

    assert.deepEqual(phases, ["implementation", "checks", "review", "checks"]);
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

for (const provider of ["codex", "claude"])
  test(`${provider}: --no-writers: failing final checks after a reviewer commit follow attribution and correction rules`, async () => {
    const stateDirectory = await mkdtemp(
      join(tmpdir(), "factory-no-writers-reviewer-fail-test-")
    );
    const implementedHead = "3".repeat(40);
    const reviewerHead = "4".repeat(40);
    const correctedHead = "5".repeat(40);
    const phases = [];
    try {
      const state = await selectedTask(
        provider,
        task,
        {
          async run(phase, context) {
            if (context.baseline) return { result: "passed" };
            phases.push(phase);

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

for (const provider of ["codex", "claude"])
  for (const hookFailed of [false, true])
    test(`${provider}: unknown checks stop before hook-gate correction (${hookFailed})`, async (t) => {
      const directory = await mkdtemp(
        join(tmpdir(), "factory-unknown-selection-")
      );
      t.after(() => rm(directory, { recursive: true, force: true }));
      let corrections = 0;
      const state = await selectedTask(
        provider,
        task,
        {
          async run(phase, context) {
            if (phase === "implementation") return implemented("2".repeat(40));
            if (phase === "checks") {
              if (context.baseline) throw new Error("baseline unavailable");
              return { result: "failed", findings: ["unknown check"] };
            }
            assert.equal(phase, "correction");
            assert.ok(context.findings.includes("[unknown] unknown check"));
            corrections++;
            return implemented("3".repeat(40));
          },
        },
        directory,
        {
          coordinatorIdentity,
          hookGate: async () => ({
            detected: hookFailed,
            evidence: hookFailed ? ["hook rejection"] : [],
          }),
        }
      );
      assert.equal(corrections, 0);
      assert.equal(state.status, "checks-failed");
      assert.equal(state.hookBypass, undefined);
      assert.equal(
        state.checkAttempts.at(-1).attribution[0].attribution,
        "unknown"
      );
    });
