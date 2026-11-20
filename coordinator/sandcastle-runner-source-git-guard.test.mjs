// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.mjs";
import { stubChecksSandbox } from "./sandcastle-runner-fixtures.mjs";

test("the checks phase is guarded: a check that moves a source branch fails the run with the diff", async () => {
  const harness = await agentPhaseHarness(async () => ({}));
  try {
    const source = harness.runner.sourceRepositoryPath;
    const head = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    harness.runner.prepareCheckEnvironment = async () => tmpdir();
    stubChecksSandbox(harness.runner);
    harness.runner.execWithDeadline = async () => {
      execFileSync("git", ["-C", source, "tag", "planted"]);
      execFileSync("git", [
        "-C",
        source,
        "update-ref",
        "refs/remotes/origin/main",
        head,
      ]);
      return { exitCode: 0, stdout: "ok", stderr: "" };
    };
    const notes = [];
    await assert.rejects(
      harness.runner.run("checks", {
        checkAttempt: 1,
        recordSourceGitNotes: async (lines) => notes.push(...lines),
      }),
      (error) =>
        error.sourceGitChanges.length === 1 &&
        /^refs\/tags\/planted: created at /.test(error.sourceGitChanges[0])
    );
    assert.deepEqual(notes, [`refs/remotes/origin/main: created at ${head}`]);
  } finally {
    await harness.cleanup();
  }
});

test("a model phase cannot delete a retained coordinator baseline ref", async () => {
  const baselineRef = "refs/heads/factory/native-test-baseline";
  const harness = await agentPhaseHarness(async () => {
    execFileSync("git", [
      "-C",
      harness.runner.sourceRepositoryPath,
      "update-ref",
      "-d",
      baselineRef,
    ]);
    return {
      stdout:
        '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
      commits: [],
      iterations: [{}],
    };
  });
  try {
    execFileSync("git", [
      "-C",
      harness.runner.sourceRepositoryPath,
      "update-ref",
      baselineRef,
      "HEAD",
    ]);
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) =>
        error.sourceGitChanges?.some((line) =>
          line.startsWith(`${baselineRef}: deleted`)
        )
    );
  } finally {
    await harness.cleanup();
  }
});

test("a model phase that changes the source repository's refs fails with the diff and no restore", async () => {
  const harness = await agentPhaseHarness(async () => {
    execFileSync("git", [
      "-C",
      harness.runner.sourceRepositoryPath,
      "tag",
      "planted",
    ]);
    return {
      stdout:
        '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
      commits: [],
      iterations: [{}],
    };
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) =>
        error.sourceGitChanges.length === 1 &&
        /^refs\/tags\/planted: created at [0-9a-f]{40}$/.test(
          error.sourceGitChanges[0]
        )
    );
    // Reported, not restored.
    execFileSync("git", [
      "-C",
      harness.runner.sourceRepositoryPath,
      "rev-parse",
      "refs/tags/planted",
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("a guard failure after the model committed keeps the model's summary and the task branch head on the error", async () => {
  const committed = "9".repeat(40);
  const harness = await agentPhaseHarness(async () => {
    execFileSync("git", [
      "-C",
      harness.runner.sourceRepositoryPath,
      "tag",
      "planted",
    ]);
    harness.modelHasRun = true;
    return {
      stdout:
        '<factory-result>{"result":"implemented","summary":"Added the loader.","choices":["YAML"]}</factory-result>',
      commits: [{ sha: committed }],
      iterations: [{}],
    };
  });
  const startHead = await harness.runner.readHead();
  harness.runner.readHead = async () =>
    harness.modelHasRun ? committed : startHead;
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) =>
        error.sourceGitChanges.length === 1 &&
        error.modelWork.head === committed &&
        error.modelWork.summary === "Added the loader." &&
        error.modelWork.choices[0] === "YAML"
    );
  } finally {
    await harness.cleanup();
  }
});

test("a guard failure with an unreadable model result and an unmoved head records no model work", async () => {
  const harness = await agentPhaseHarness(async () => {
    execFileSync("git", [
      "-C",
      harness.runner.sourceRepositoryPath,
      "tag",
      "planted",
    ]);
    return { stdout: "no result tag", commits: [], iterations: [{}] };
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) =>
        error.sourceGitChanges.length === 1 && error.modelWork === undefined
    );
  } finally {
    await harness.cleanup();
  }
});
