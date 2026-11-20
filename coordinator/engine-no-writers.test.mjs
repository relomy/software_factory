import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { selectedTask } from "./model-selection-fixtures.mjs";
import { runTask } from "./engine.mjs";
import { task, coordinatorIdentity, implemented } from "./engine-fixtures.mjs";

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
