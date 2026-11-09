import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";

const task = {
  id: "pilot-task",
  input: {
    head: "1".repeat(40),
    specRevision: "2".repeat(40),
  },
};

test("checks-only resume continues the saved head into independent review", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resume-test-"));
  const implementedHead = "3".repeat(40);
  const firstCalls = [];
  try {
    const failed = await runTask(task, {
      async run(phase) {
        firstCalls.push(phase);
        if (phase === "readiness") return { result: "ready" };
        if (phase === "implementation") return { result: "implemented", head: implementedHead };
        return { result: "failed", findings: ["check failed"] };
      },
    }, stateDirectory);

    assert.equal(failed.status, "checks-failed");
    assert.deepEqual(firstCalls, ["readiness", "implementation", "checks"]);

    const resumedCalls = [];
    const completed = await runTask(task, {
      async run(phase, context) {
        resumedCalls.push(phase);
        if (phase === "checks") return { result: "passed" };
        assert.equal(phase, "review");
        return {
          result: "approved",
          reviewedHead: context.currentHead,
          specRevision: context.inputIdentity.specRevision,
        };
      },
    }, stateDirectory, { resumeChecks: true });

    assert.equal(completed.status, "human-review");
    assert.equal(completed.currentHead, implementedHead);
    assert.deepEqual(resumedCalls, ["checks", "review"]);
    const saved = JSON.parse(await readFile(join(stateDirectory, "pilot-task.json"), "utf8"));
    assert.equal(saved.history.filter((entry) => entry.phase === "implementation").length, 2);
    assert.deepEqual(saved.reviewedHeads, [{ head: implementedHead, specRevision: task.input.specRevision }]);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("checks-only resume rejects a changed specification before running phases", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resume-test-"));
  try {
    await runTask(task, {
      async run(phase) {
        if (phase === "readiness") return { result: "ready" };
        if (phase === "implementation") return { result: "implemented", head: "3".repeat(40) };
        return { result: "failed", findings: ["check failed"] };
      },
    }, stateDirectory);

    let calls = 0;
    await assert.rejects(
      runTask({ ...task, input: { ...task.input, specRevision: "4".repeat(40) } }, {
        async run() { calls += 1; return { result: "passed" }; },
      }, stateDirectory, { resumeChecks: true }),
      /matching task identity/,
    );
    assert.equal(calls, 0);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("checks-only resume applies bounded check corrections before review", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resume-test-"));
  const initialHead = "5".repeat(40);
  const correctedHead = "6".repeat(40);
  try {
    await runTask(task, {
      async run(phase) {
        if (phase === "readiness") return { result: "ready" };
        if (phase === "implementation") return { result: "implemented", head: initialHead };
        return { result: "failed", findings: ["check failed"] };
      },
    }, stateDirectory);

    const resumedCalls = [];
    const completed = await runTask(task, {
      async run(phase, context) {
        resumedCalls.push(phase);
        if (phase === "checks") {
          return resumedCalls.filter((name) => name === "checks").length === 1
            ? { result: "failed", findings: ["ruff failed"] }
            : { result: "passed" };
        }
        if (phase === "correction") {
          assert.deepEqual(context.findings, ["ruff failed"]);
          return { result: "implemented", head: correctedHead };
        }
        assert.equal(phase, "review");
        return {
          result: "approved",
          reviewedHead: context.currentHead,
          specRevision: context.inputIdentity.specRevision,
        };
      },
    }, stateDirectory, { resumeChecks: true });

    assert.equal(completed.status, "human-review");
    assert.equal(completed.currentHead, correctedHead);
    assert.equal(completed.correctionCycles, 1);
    assert.deepEqual(resumedCalls, ["checks", "correction", "checks", "review"]);
    assert.equal(completed.history.some((entry) => entry.phase === "implementation" && entry.status === "started"), true);
    assert.equal(completed.history.filter((entry) => entry.phase === "implementation" && entry.status === "started").length, 1);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("checks-only resume stops after two check correction cycles", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resume-test-"));
  try {
    await runTask(task, {
      async run(phase) {
        if (phase === "readiness") return { result: "ready" };
        if (phase === "implementation") return { result: "implemented", head: "7".repeat(40) };
        return { result: "failed", findings: ["check failed"] };
      },
    }, stateDirectory);

    let nextHead = 8;
    const calls = [];
    const state = await runTask(task, {
      async run(phase) {
        calls.push(phase);
        if (phase === "checks") return { result: "failed", findings: ["still failing"] };
        assert.equal(phase, "correction");
        const head = String(nextHead).repeat(40);
        nextHead += 1;
        return { result: "implemented", head };
      },
    }, stateDirectory, { resumeChecks: true });

    assert.equal(state.status, "checks-failed");
    assert.equal(state.correctionCycles, 2);
    assert.deepEqual(calls, ["checks", "correction", "checks", "correction", "checks"]);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
