import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { task, coordinatorIdentity, implemented } from "./engine-fixtures.ts";
import type { PhaseContext } from "./run-task-types.ts";

test("invalid phase verdict preserves returned evidence and records structured failure with unknown usage", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-invalid-evidence-test-"),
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
          async run(phase: string, context: PhaseContext) {
            if (phase === "implementation") {
              await context.captureEvidence!({
                returnedState: "available",
                returned: raw,
              });
              return { result: "unexpected" };
            }
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /Unsupported implementation result/,
    );
    const state = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
    );
    const refs = state.history[0].evidence;
    assert.equal(refs.length, 2);
    const returnedArtifact = JSON.parse(
      await readFile(join(stateDirectory, refs[0].path), "utf8"),
    );
    assert.deepEqual(returnedArtifact.returned, raw);
    const failureArtifact = JSON.parse(
      await readFile(join(stateDirectory, refs[1].path), "utf8"),
    );
    assert.match(
      failureArtifact.error.fields.message,
      /Unsupported implementation result/,
    );
    assert.equal(state.history[0].result, undefined);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("thrown errors retain non-enumerable partial data without inventing usage", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-thrown-evidence-test-"),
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
        { coordinatorIdentity },
      ),
      /transport stopped/,
    );
    const state = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
    );
    const evidence = JSON.parse(
      await readFile(
        join(stateDirectory, state.history[0].evidence[0].path),
        "utf8",
      ),
    );
    assert.equal(
      evidence.error.fields.partialResult.stdout,
      "partial response",
    );
    assert.equal(
      evidence.error.fields.partialResult.iterations[0].usage,
      undefined,
    );
    assert.equal(
      evidence.error.fields.partialResult.iterations[0].sessionId,
      "partial-session",
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("check errors preserve diagnostic filenames and structured failure metadata", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-check-error-test-"),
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
            const error: Error & {
              diagnostics?: string[];
              checkDiagnostic?: unknown;
            } = new Error(diagnostic.reason);
            error.diagnostics = [
              "check-attempt-001-check-01.stdout",
              "check-attempt-001-check-01.error.json",
            ];
            error.checkDiagnostic = diagnostic;
            throw error;
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /Run aborted/,
    );

    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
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
