// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

// What a guard failure carries: the ref changes, and the model's work when the phase read any.
interface SourceGitError extends Error {
  sourceGitChanges: string[];
  modelWork?: { head: string; summary: string; choices: string[] };
}

// A guard failure after the model committed and gave a readable result.
interface SourceGitModelWorkError extends SourceGitError {
  modelWork: NonNullable<SourceGitError["modelWork"]>;
}

test("the checks phase is guarded: a check that moves a source branch fails the run with the diff", async () => {
  const harness = await agentPhaseHarness(async () => ({}));
  try {
    const source = harness.runner.sourceRepositoryPath;
    const head = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    // The check moves a source branch and leaves an informational ref behind.
    harness.state.probeResult = (command) => {
      if (command.endsWith(" npm test")) {
        execFileSync("git", ["-C", source, "tag", "planted"]);
        execFileSync("git", [
          "-C",
          source,
          "update-ref",
          "refs/remotes/origin/main",
          head,
        ]);
      }
      return { exitCode: 0, stdout: "ok", stderr: "" };
    };
    const notes: string[] = [];
    await assert.rejects(
      harness.runner.run("checks", {
        checkAttempt: 1,
        observation: undefined,
        recordSourceGitNotes: (lines) => {
          if (isStrings(lines)) notes.push(...lines);
        },
      }),
      (error: SourceGitError) =>
        error.sourceGitChanges.length === 1 &&
        error.sourceGitChanges.some((line) =>
          /^refs\/tags\/planted: created at /.test(line),
        ),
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
      (error: SourceGitError) =>
        error.sourceGitChanges.some((line) =>
          line.startsWith(`${baselineRef}: deleted`),
        ),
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
      (error: SourceGitError) =>
        error.sourceGitChanges.length === 1 &&
        error.sourceGitChanges.some((line) =>
          /^refs\/tags\/planted: created at [0-9a-f]{40}$/.test(line),
        ),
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
    harness.sandbox.head = committed;
    return {
      stdout:
        '<factory-result>{"result":"implemented","summary":"Added the loader.","choices":["YAML"]}</factory-result>',
      commits: [{ sha: committed }],
      iterations: [{}],
    };
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error: SourceGitModelWorkError) =>
        error.sourceGitChanges.length === 1 &&
        error.modelWork.head === committed &&
        error.modelWork.summary === "Added the loader." &&
        error.modelWork.choices[0] === "YAML",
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
      (error: SourceGitError) =>
        error.sourceGitChanges.length === 1 && error.modelWork === undefined,
    );
  } finally {
    await harness.cleanup();
  }
});
