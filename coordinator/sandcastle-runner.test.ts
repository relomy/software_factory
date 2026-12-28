// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureLocalBranch } from "./host-git-tool.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { runnerWith, task } from "./sandcastle-runner-fixtures.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

test("missing runner arguments describe provider-specific authentication", () => {
  const options = {
    task,
    modelSelection: { provider: "claude", model: "sonnet" },
  };
  assert.throws(
    // @ts-expect-error -- The test omits the required arguments on purpose.
    () => new SandcastlePhaseRunner(options),
    (error: Error) => {
      assert.match(error.message, /--repo/);
      assert.match(error.message, /Codex.*--codex-home/);
      assert.match(error.message, /Claude.*--claude-token-file/);
      return true;
    },
  );
});

test("an Explore runner refuses implementation phases before opening a sandbox", async () => {
  const runner = new SandcastlePhaseRunner({
    task,
    repositoryPath: "/unused",
    branch: "factory/explore-test",
    model: "fixture",
    codexHome: "/unused/auth",
    checks: [],
    exploration: true,
    diagnosticsDirectory: "/unused/diagnostics",
    cacheDirectory: "/unused/cache",
    runtimeDirectory: "/unused/runtime",
  });
  await assert.rejects(
    runner.run("implementation", {
      observation: undefined,
      recordSourceGitNotes: () => {},
    }),
    /Explore runner only supports exploration/,
  );
});

test("task repository setup accepts the local branch created by clone --no-checkout", async () => {
  const repositoryPath = await mkdtemp(join(tmpdir(), "factory-branch-test-"));
  try {
    createScratchRepo(repositoryPath);
    execFileSync("git", [
      "-C",
      repositoryPath,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "seed",
    ]);
    const head = execFileSync(
      "git",
      ["-C", repositoryPath, "rev-parse", "main"],
      { encoding: "utf8" },
    ).trim();
    execFileSync("git", [
      "-C",
      repositoryPath,
      "update-ref",
      "refs/remotes/origin/main",
      head,
    ]);

    assert.doesNotThrow(() => ensureLocalBranch("git", repositoryPath, "main"));
    assert.equal(
      execFileSync("git", ["-C", repositoryPath, "rev-parse", "main"], {
        encoding: "utf8",
      }).trim(),
      head,
    );
  } finally {
    await rm(repositoryPath, { recursive: true, force: true });
  }
});

test("task branch creation starts at the pinned base and rejects a reused branch at another head", async () => {
  const repositoryPath = await mkdtemp(
    join(tmpdir(), "factory-pinned-branch-test-"),
  );
  try {
    createScratchRepo(repositoryPath);
    execFileSync("git", [
      "-C",
      repositoryPath,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "seed",
    ]);
    const baseHead = execFileSync(
      "git",
      ["-C", repositoryPath, "rev-parse", "main"],
      { encoding: "utf8" },
    ).trim();

    assert.doesNotThrow(() =>
      ensureLocalBranch("git", repositoryPath, "factory/task-123", baseHead),
    );
    assert.equal(
      execFileSync(
        "git",
        ["-C", repositoryPath, "rev-parse", "factory/task-123"],
        { encoding: "utf8" },
      ).trim(),
      baseHead,
    );
    const tree = execFileSync(
      "git",
      ["-C", repositoryPath, "rev-parse", "main^{tree}"],
      { encoding: "utf8" },
    ).trim();
    const advancedHead = execFileSync(
      "git",
      [
        "-C",
        repositoryPath,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit-tree",
        tree,
        "-p",
        baseHead,
        "-m",
        "advance task branch",
      ],
      { encoding: "utf8" },
    ).trim();
    execFileSync("git", [
      "-C",
      repositoryPath,
      "update-ref",
      "refs/heads/factory/task-123",
      advancedHead,
    ]);
    assert.throws(
      () =>
        ensureLocalBranch("git", repositoryPath, "factory/task-123", baseHead),
      /expected pinned base/,
    );
  } finally {
    await rm(repositoryPath, { recursive: true, force: true });
  }
});

test("setup commands must be non-blank strings", () => {
  for (const setup of [[""], ["npm ci", "   "], [42], "npm ci"])
    assert.throws(
      // @ts-expect-error -- The runner validates setup commands that JavaScript callers can get wrong.
      runnerWith({ setup }),
      /setup commands must be non-blank strings/,
      JSON.stringify(setup),
    );
  assert.doesNotThrow(runnerWith({ setup: ["npm ci"] }));
});
