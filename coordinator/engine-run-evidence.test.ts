import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";
import { task, coordinatorIdentity, implemented } from "./engine-fixtures.ts";

interface HeadContext {
  currentHead: string;
}
interface EvidenceContext extends HeadContext {
  captureEvidence(evidence: unknown): Promise<unknown>;
}

test("normal task completion records pinned identities and a passing check attempt", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-complete-test-"),
  );
  const calls: string[] = [];
  try {
    const state = await runTask(
      task,
      {
        async run(phase: string, context: HeadContext) {
          calls.push(phase);

          if (phase === "implementation") return implemented("3".repeat(40));
          if (phase === "checks")
            return {
              result: "passed",
              diagnostics: ["check-attempt-001-check-01.stdout"],
            };
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity },
    );

    assert.equal(state.status, "human-review");
    assert.deepEqual(calls, ["implementation", "checks", "review"]);
    assert.deepEqual(state.coordinatorIdentity, coordinatorIdentity);
    assert.equal(state.checkAttempts.length, 1);
    assert.ok(state.checkAttempts[0]);
    assert.deepEqual(state.checkAttempts[0].diagnostics, [
      "check-attempt-001-check-01.stdout",
    ]);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("phase evidence keeps the full returned object apart from normalized policy results", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-evidence-test-"),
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
        async run(phase: string, context: EvidenceContext) {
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
            result: "reviewed",
            reviewedHead: context.currentHead,
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity },
    );
    const entry = state.history[0];
    assert.ok(entry);
    const reference = entry.evidence?.[0];
    assert.ok(isRecord(reference));
    assert.ok(typeof reference.path === "string");
    assert.equal(
      reference.path.startsWith(
        "evidence/pilot-task/implementation-attempt-001-",
      ),
      true,
    );
    const artifact = readJson(
      await readFile(join(stateDirectory, reference.path), "utf8"),
    );
    assert.ok(isRecord(artifact));
    const returned = artifact.returned;
    assert.ok(isRecord(returned));
    assert.ok(Array.isArray(returned.iterations));
    assert.ok(isRecord(returned.iterations[0]));
    assert.deepEqual(returned.iterations[0].usage, raw.iterations[0]?.usage);
    assert.equal(returned.sessionId, undefined);
    assert.ok(isRecord(returned.futureField));
    assert.equal(returned.futureField.retained, true);
    assert.deepEqual(returned.absentField, { $type: "undefined" });
    assert.deepEqual(returned.resume, {
      $type: "function",
      name: "resume",
    });
    const result: Record<string, unknown> | undefined = entry.result;
    assert.ok(result);
    assert.equal(result.ignoredByPolicy, undefined);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
