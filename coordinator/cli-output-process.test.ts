// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

test("the CLI prints phase, error, evidence and writer identity for a failed --no-writers run and exits nonzero", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-cli-output-"));
  try {
    const repository = createScratchRepo(join(root, "repo"));
    await writeFile(
      join(repository, ".factory.json"),
      JSON.stringify({ checks: ["true"] }),
    );
    execFileSync("git", ["-C", repository, "add", ".factory.json"]);
    execFileSync("git", [
      "-C",
      repository,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-q",
      "-m",
      "seed",
    ]);
    const taskPath = join(root, "task.json");
    const stateDirectory = join(root, "state");
    // The fixture has no implementation outcome, so the implementation phase fails.
    await writeFile(
      taskPath,
      JSON.stringify({
        id: "cli-fail",
        input: {},
        outcomes: {},
      }),
    );
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./cli.ts", import.meta.url)),
        "run",
        "--task",
        taskPath,
        "--implement-from-main",
        "--no-writers",
        "--repo",
        repository,
        "--state-dir",
        stateDirectory,
      ],
      // Run from the target repository: its HEAD is not the coordinator checkout's.
      { encoding: "utf8", cwd: repository },
    );
    assert.notEqual(result.status, 0);
    const output = JSON.parse(
      result.stdout.slice(0, result.stdout.indexOf("\n}") + 2),
    );
    assert.equal(output.status, "failed");
    assert.equal(output.phase, "implementation");
    assert.match(output.error, /Fixture has no implementation outcome/);
    assert.equal(output.evidence.length, 1);
    assert.deepEqual(output.writerIdentity, { mode: "none", login: null });
    assert.match(result.stdout, /Writer identity: none/);
    assert.match(result.stderr, /Fixture has no implementation outcome/);
    const saved = JSON.parse(
      await readFile(join(root, "state", "cli-fail.json"), "utf8"),
    );
    assert.equal(saved.writerIdentity.mode, "none");
    assert.equal(saved.report.status, "not-published");
    const diagnosticsDirectory = join(
      stateDirectory,
      "diagnostics",
      "cli-fail",
    );
    const lifecyclePath = join(
      diagnosticsDirectory,
      "coordinator-lifecycle.jsonl",
    );
    const lifecycle = (await readFile(lifecyclePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      lifecycle.map(({ event }) => event),
      ["run-started", "run-error", "run-ended", "process-exit"],
    );
    const started = lifecycle[0];
    const coordinatorCheckout = fileURLToPath(new URL("..", import.meta.url));
    const coordinatorHead = git(coordinatorCheckout, "rev-parse", "HEAD");
    assert.notEqual(git(repository, "rev-parse", "HEAD"), coordinatorHead);
    assert.equal(started.coordinatorCommit, coordinatorHead);
    assert.equal(typeof started.coordinatorDirty, "boolean");
    for (const value of Object.values(started)) {
      assert.equal(
        JSON.stringify(value).includes(coordinatorCheckout.replace(/\/$/, "")),
        false,
      );
    }
    assert.equal(new Set(lifecycle.map(({ runId }) => runId)).size, 1);
    assert.equal(lifecycle.at(-1).exitCode, result.status);
    assert.deepEqual(saved.diagnosticsRunIds, [lifecycle[0].runId]);
    assert.equal((await stat(diagnosticsDirectory)).mode & 0o777, 0o700);
    assert.equal((await stat(lifecyclePath)).mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the CLI exits 3 when a run ends needs-human", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-cli-exit-"));
  try {
    const repository = createScratchRepo(join(root, "repo"));
    await writeFile(
      join(repository, ".factory.json"),
      JSON.stringify({ checks: ["true"] }),
    );
    execFileSync("git", ["-C", repository, "add", ".factory.json"]);
    execFileSync("git", [
      "-C",
      repository,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-q",
      "-m",
      "seed",
    ]);
    const taskPath = join(root, "task.json");
    await writeFile(
      taskPath,
      JSON.stringify({
        id: "cli-question",
        input: {},
        outcomes: {
          implementation: { result: "question", questions: ["Which API?"] },
        },
      }),
    );
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./cli.ts", import.meta.url)),
        "run",
        "--task",
        taskPath,
        "--implement-from-main",
        "--no-writers",
        "--repo",
        repository,
        "--state-dir",
        join(root, "state"),
      ],
      { encoding: "utf8" },
    );
    assert.match(result.stdout, /"status": "needs-human"/);
    assert.equal(result.status, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
