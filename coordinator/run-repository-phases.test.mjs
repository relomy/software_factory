// Every execution phase of a new run executes in the run's independent repository: deterministic runner and CLI
// wiring over real temporary Git repositories and fixture sandboxes (no Seatbelt, no model).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.mjs";
import { initializeRunRepository } from "./run-repository.mjs";
import { SandcastlePhaseRunner } from "./sandcastle-runner.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

async function withFixture(body) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-phase-roots-"))
  );
  try {
    const source = join(root, "source");
    git(root, "init", "-q", "-b", "main", source);
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    await writeFile(join(source, ".factory.json"), '{"checks":["true"]}');
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    await body({
      root,
      source,
      codexHome,
      head: git(source, "rev-parse", "main"),
      stateDirectory: join(root, "state"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runRepositoryFor({ root, source, head }) {
  let metadata;
  await initializeRunRepository({
    sourcePath: source,
    startingCommit: head,
    runId: "run-1",
    taskId: "phase-roots",
    taskRef: "refs/heads/factory/phase-roots",
    directory: join(root, "state", "runtime", "phase-roots"),
    git,
    record: (recorded) => {
      metadata = { ...recorded };
    },
  });
  return metadata;
}

// The CLI hands the runner the source checkout; the engine's context moves it into the run repository.
function sourceRunner(fixture, { worktrees, providers, sandbox, closes }) {
  return new SandcastlePhaseRunner({
    task: {
      id: "phase-roots",
      request: "Implement it.",
      input: { head: fixture.head },
    },
    repositoryPath: fixture.source,
    branch: "factory/phase-roots",
    model: "gpt-6-luna",
    codexHome: fixture.codexHome,
    checks: ["true"],
    setup: [],
    diagnosticsDirectory: join(fixture.root, "diagnostics"),
    cacheDirectory: join(fixture.root, "cache"),
    runtimeDirectory: join(fixture.root, "state", "runtime", "phase-roots"),
    createWorktreeImpl: async (options) => {
      worktrees.push(options);
      const worktreePath = join(fixture.root, `worktree-${worktrees.length}`);
      await mkdir(worktreePath);
      return {
        worktreePath,
        createSandbox: async () => sandbox,
        close: async () => closes.push(worktreePath),
      };
    },
    resolveGitTool: () =>
      execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(),
    sandboxProvider: (options) => {
      providers.push(options);
      return { provider: "fixture-seatbelt", options };
    },
  });
}

const cleanSandbox = (head) => ({
  async exec(command) {
    if (command === "git rev-parse HEAD")
      return { exitCode: 0, stdout: `${head}\n`, stderr: "" };
    if (command.startsWith("git status"))
      return { exitCode: 0, stdout: "", stderr: "" };
    // The check temp directory lives on the host under the runtime directory, as it does in a real sandbox.
    if (/^(?:mkdir -p|chmod 700) /u.test(command)) {
      execFileSync("sh", ["-c", command]);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return { exitCode: 0, stdout: "[]", stderr: "" };
  },
  async close() {},
});

test("checks, baselines and guards root in the run repository and grant the original source nothing", () =>
  withFixture(async (fixture) => {
    const metadata = await runRepositoryFor(fixture);
    const sourceBefore = git(fixture.source, "for-each-ref");
    const worktrees = [];
    const providers = [];
    const closes = [];
    const recorded = [];
    const runner = sourceRunner(fixture, {
      worktrees,
      providers,
      sandbox: cleanSandbox(fixture.head),
      closes,
    });
    const context = {
      runRepository: metadata,
      recordTaskWorkspace: (path) => recorded.push(path),
      currentHead: fixture.head,
      head: fixture.head,
      checkAttempt: 1,
    };

    const checks = await runner.run("checks", context);
    assert.equal(checks.result, "passed");
    const baseline = await runner.run("checks", {
      ...context,
      baseline: true,
    });
    assert.equal(baseline.result, "passed");
    await runner.close();

    // The task worktree and the baseline worktree both come from the run repository.
    assert.deepEqual(
      worktrees.map((worktree) => worktree.cwd),
      [metadata.repositoryPath, metadata.repositoryPath]
    );
    assert.deepEqual(recorded, [join(fixture.root, "worktree-1")]);
    // The source repository is never a root, mount or guard location; the run repository's refs are guarded.
    const grants = providers.flatMap((options) =>
      options.mounts.map((mount) => mount.hostPath)
    );
    assert.ok(grants.length > 0);
    for (const hostPath of grants)
      assert.ok(
        !hostPath.startsWith(`${fixture.source}/`) &&
          hostPath !== fixture.source,
        `unexpected source mount ${hostPath}`
      );
    assert.ok(
      grants.some((hostPath) =>
        hostPath.startsWith(join(metadata.repositoryPath, ".git"))
      ),
      "guard mounts are in the run repository"
    );
    assert.equal(
      (await runner.sourceGitGuard()) && runner.sourceRepositoryPath,
      metadata.repositoryPath
    );
    // The retained task worktree is not closed away; only the throwaway baseline one is.
    assert.deepEqual(closes, [join(fixture.root, "worktree-2")]);
    assert.equal(git(fixture.source, "for-each-ref"), sourceBefore);
    assert.equal(git(fixture.source, "worktree", "list").split("\n").length, 1);
  }));

test("a setup or open failure keeps the run repository and its worktree, never reaching the source", () =>
  withFixture(async (fixture) => {
    const metadata = await runRepositoryFor(fixture);
    const sourceRefs = git(fixture.source, "for-each-ref");
    const worktrees = [];
    const closes = [];
    const recorded = [];
    const runner = sourceRunner(fixture, {
      worktrees,
      providers: [],
      sandbox: {
        async exec() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        async close() {},
      },
      closes,
    });
    // The fixture sandbox cannot report the starting head, so opening stops after the worktree exists.
    await assert.rejects(
      runner.run("checks", {
        runRepository: metadata,
        recordTaskWorkspace: (path) => recorded.push(path),
        currentHead: fixture.head,
        checkAttempt: 1,
      }),
      /started at/
    );
    assert.equal(worktrees[0].cwd, metadata.repositoryPath);
    assert.equal(recorded.length, 1);
    assert.deepEqual(closes, [], "the run's worktree is retained");
    assert.equal(
      git(metadata.repositoryPath, "rev-parse", metadata.taskRef),
      fixture.head
    );
    assert.equal(git(fixture.source, "for-each-ref"), sourceRefs);
  }));

test("a runner already open without a run repository refuses to continue in one", () =>
  withFixture(async (fixture) => {
    const metadata = await runRepositoryFor(fixture);
    const runner = sourceRunner(fixture, {
      worktrees: [],
      providers: [],
      sandbox: cleanSandbox(fixture.head),
      closes: [],
    });
    await runner.open(undefined, fixture.head);
    await assert.rejects(
      runner.run("checks", {
        runRepository: metadata,
        currentHead: fixture.head,
        checkAttempt: 1,
      }),
      /not rooted in run repository/
    );
    assert.equal(runner.sourceRepositoryPath, fixture.source);
  }));

test("a new implementation run creates its repository before the runner sees it and hooks read it", () =>
  withFixture(async (fixture) => {
    const seen = [];
    let head;
    const dependencies = {
      createWriters: async () => {
        throw new Error("no writers");
      },
      async createPhaseRunner(options) {
        // The CLI names the source checkout; only the engine's context supplies the run repository.
        assert.equal(options.repositoryPath, fixture.source);
        return {
          async run(phase, context) {
            seen.push([phase, context.runRepository?.repositoryPath]);
            const repository = context.runRepository.repositoryPath;
            if (phase === "implementation") {
              git(repository, "checkout", "-q", options.branch);
              git(repository, "commit", "-q", "--allow-empty", "-m", "feat: x");
              head = git(repository, "rev-parse", "HEAD");
              return { result: "implemented", head };
            }
            if (phase === "checks") return { result: "passed" };
            return { result: "approved", reviewedHead: context.currentHead };
          },
        };
      },
    };
    const log = console.log;
    console.log = () => {};
    let exitCode;
    try {
      exitCode = await main(
        [
          "run",
          "--task",
          await writeTask(fixture.root),
          "--implement-from-main",
          "--no-writers",
          "--runner",
          "sandcastle",
          "--model",
          "gpt-6-luna",
          "--codex-home",
          fixture.codexHome,
          "--repo",
          fixture.source,
          "--state-dir",
          fixture.stateDirectory,
        ],
        dependencies
      );
    } finally {
      console.log = log;
    }
    assert.equal(exitCode, 0);
    const repository = join(
      fixture.stateDirectory,
      "runtime",
      "phase-roots",
      "repository"
    );
    assert.deepEqual(
      seen,
      ["implementation", "checks", "review"].map((phase) => [phase, repository])
    );
    const saved = JSON.parse(
      await readFile(join(fixture.stateDirectory, "phase-roots.json"), "utf8")
    );
    assert.equal(saved.runRepository.sourcePath, fixture.source);
    assert.equal(saved.runRepository.startingCommit, fixture.head);
    assert.equal(saved.runRepository.currentHead, head);
    // The source never saw the model's commit, and the hook gate verified the range where it lives.
    assert.throws(() =>
      git(fixture.source, "cat-file", "-e", `${head}^{commit}`)
    );
    assert.equal(saved.hookBypass.detected, false);
  }));

async function writeTask(root) {
  const path = join(root, "task.json");
  await writeFile(
    path,
    JSON.stringify({ id: "phase-roots", request: "Do it.", input: {} })
  );
  return path;
}
