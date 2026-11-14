// Real Sandcastle and Seatbelt, no model, no credentials (a placeholder auth.json satisfies the runner's preflight).
// Skipped where Seatbelt is unusable. The fixture source is this repository's own hook setup (husky, lint-staged,
// prettier, the commit subject check) and the sandbox's setup is `npm ci`, which needs the npm cache or network.
// The runner starts from the source checkout, as the CLI builds it; the engine's phase context moves it into the
// run's independent repository.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  cp,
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
import { initializeRunRepository } from "./run-repository.mjs";
import {
  SandcastlePhaseRunner,
  resolveCommandLineToolsGit,
} from "./sandcastle-runner.mjs";

const repositoryRoot = join(import.meta.dirname, "..");

function skipReason() {
  if (process.platform !== "darwin") return "Seatbelt unavailable";
  try {
    execFileSync(
      "/usr/bin/sandbox-exec",
      ["-p", "(version 1)(allow default)", "/usr/bin/true"],
      { stdio: "ignore" }
    );
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    resolveCommandLineToolsGit();
    return false;
  } catch {
    return "Seatbelt or Command Line Tools Git unavailable";
  }
}

const git = (cwd, ...args) =>
  execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  ).trim();

// A source holding this repository's hook files, with husky run on the host as the operator does.
async function sourceWithHuskyOnHost(root) {
  const source = join(root, "app");
  await mkdir(source);
  git(source, "init", "--quiet", "--initial-branch=main");
  for (const path of [
    "package.json",
    "package-lock.json",
    ".lintstagedrc",
    ".prettierrc",
    ".husky/commit-msg",
    ".husky/pre-commit",
    "scripts/check-commit-subject.sh",
  ]) {
    await mkdir(join(source, path, ".."), { recursive: true });
    await cp(join(repositoryRoot, path), join(source, path));
  }
  await writeFile(join(source, ".gitignore"), "node_modules/\n.sandcastle/\n");
  git(source, "add", ".");
  // Fixture setup (no hooks exist yet): this is not a hook bypass.
  git(source, "commit", "--quiet", "--no-verify", "-m", "fixture");
  execFileSync(
    process.execPath,
    [join(repositoryRoot, "node_modules/husky/bin.js")],
    { cwd: source, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" }
  );
  return source;
}

async function withNativeRun(body) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-independent-phases-"))
  );
  let runner;
  try {
    const source = await sourceWithHuskyOnHost(root);
    const head = git(source, "rev-parse", "main");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await chmod(codexHome, 0o700);
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    let runRepository;
    await initializeRunRepository({
      sourcePath: source,
      startingCommit: head,
      runId: "run-1",
      taskId: "independent-phases",
      taskRef: "refs/heads/factory/independent-phases",
      directory: join(root, "state", "runtime", "independent-phases"),
      git,
      record: (metadata) => {
        runRepository = { ...metadata };
      },
    });
    const makeRunner = (checks, { readOnly = false } = {}) =>
      (runner = new SandcastlePhaseRunner({
        task: { id: "independent-phases", request: "x", input: { head } },
        repositoryPath: source,
        branch: "factory/independent-phases",
        model: "none",
        codexHome,
        // Ordered native setup: `npm ci` runs husky's `prepare`, whose config write the sandbox denies.
        setup: readOnly ? [] : ["npm ci"],
        readOnly,
        checks,
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory: join(root, "cache"),
        runtimeDirectory: join(root, "state", "runtime", "independent-phases"),
      }));
    await body({ root, source, head, runRepository, makeRunner });
  } finally {
    await runner?.close();
    await rm(root, { recursive: true, force: true });
  }
}

const commit = (subject) =>
  `git -c user.name=T -c user.email=t@example.com commit -m '${subject}'`;

test(
  "checks run in the run repository: source writes are denied, hooks reject and accept commits, source refs stay put",
  { skip: skipReason() },
  async () => {
    await withNativeRun(async ({ source, head, runRepository, makeRunner }) => {
      const sourceBefore = git(source, "for-each-ref");
      const sourceConfig = git(source, "config", "--list", "--local");
      const runner = makeRunner([
        `touch '${source}/forbidden' && exit 1 || true`,
        "printf 'const   a  =  {b:1}\\n' > probe.js && git add probe.js",
        `${commit("bad subject here")} && exit 1 || true`,
        commit("feat: add probe file"),
        'test -z "$(git status --porcelain)"',
      ]);
      const recorded = [];
      const result = await runner.run("checks", {
        runRepository,
        recordTaskWorkspace: (path) => recorded.push(path),
        currentHead: head,
        checkAttempt: 1,
      });
      assert.equal(result.result, "passed", JSON.stringify(result));

      // The valid task commit exists in the run repository only, formatted by lint-staged.
      const workspace = recorded[0];
      assert.ok(workspace.startsWith(`${runRepository.repositoryPath}/`));
      const taskHead = git(
        runRepository.repositoryPath,
        "rev-parse",
        runRepository.taskRef
      );
      assert.notEqual(taskHead, head);
      assert.equal(
        git(runRepository.repositoryPath, "show", `${taskHead}:probe.js`),
        "const a = { b: 1 };"
      );
      assert.throws(() =>
        git(source, "cat-file", "-e", `${taskHead}^{commit}`)
      );
      assert.equal(git(source, "for-each-ref"), sourceBefore);
      assert.equal(git(source, "config", "--list", "--local"), sourceConfig);
      await assert.rejects(readFile(join(source, "forbidden")), {
        code: "ENOENT",
      });
    });
  }
);

test(
  "runtime guard tolerates source checkpoint refs, detects forged runtime refs, and a failed phase keeps all work",
  { skip: skipReason() },
  async () => {
    await withNativeRun(async ({ source, head, runRepository, makeRunner }) => {
      const runner = makeRunner(["true"]);
      const workspaces = [];
      runner.adoptRunRepository({
        runRepository,
        recordTaskWorkspace: (path) => workspaces.push(path),
      });
      await runner.open(undefined, head);
      const guard = await runner.sourceGitGuard();
      await guard.around(async () => {
        git(source, "update-ref", "refs/checkpoints/host", head);
        const result = await runner.sandbox.exec(
          "git commit --allow-empty -q -m 'feat: native work'"
        );
        assert.equal(result.exitCode, 0, result.stdout + result.stderr);
      });
      for (const ref of [
        "refs/checkpoints/forged",
        "refs/tags/forged",
        "refs/stash",
        "refs/heads/forged",
      ])
        await assert.rejects(
          guard.around(async () => {
            const result = await runner.sandbox.exec(
              `git update-ref ${ref} HEAD`
            );
            assert.equal(result.exitCode, 0, result.stderr);
          }),
          /git data/u
        );
      await runner.sandbox.exec(
        "echo retained > untracked.txt && echo dirty > package.json"
      );
      // Closing after a failure keeps committed, dirty and untracked work in the run repository.
      await runner.close({ discard: true });
      const [workspace] = workspaces;
      assert.ok(workspace.startsWith(`${runRepository.repositoryPath}/`));
      assert.equal(
        await readFile(join(workspace, "untracked.txt"), "utf8"),
        "retained\n"
      );
      assert.match(git(workspace, "status", "--porcelain"), /package\.json/u);
      assert.equal(
        git(
          runRepository.repositoryPath,
          "rev-parse",
          "refs/checkpoints/forged"
        ),
        git(runRepository.repositoryPath, "rev-parse", runRepository.taskRef)
      );
      assert.equal(git(source, "rev-parse", "refs/checkpoints/host"), head);
    });
  }
);

test(
  "a new runner reopens the recorded run repository and its preserved workspace at the committed head, and keeps dirty or untracked work",
  { skip: skipReason() },
  async () => {
    await withNativeRun(async ({ head, runRepository, makeRunner }) => {
      const workspaces = [];
      const first = makeRunner([
        "echo recovered > work.txt && git add work.txt",
        commit("feat: recovered work"),
      ]);
      assert.equal(
        (
          await first.run("checks", {
            runRepository,
            recordTaskWorkspace: (path) => workspaces.push(path),
            currentHead: head,
            checkAttempt: 1,
          })
        ).result,
        "passed"
      );
      await first.close();
      // What the engine persists after the phase: the saved run's head and workspace.
      const taskHead = git(
        runRepository.repositoryPath,
        "rev-parse",
        runRepository.taskRef
      );
      assert.notEqual(taskHead, head);
      const saved = {
        ...runRepository,
        currentHead: taskHead,
        taskWorkspace: workspaces[0],
      };

      // A fresh runner (a new process) reopens exactly that repository, never the source, at the saved head.
      const second = makeRunner(["true"]);
      second.adoptRunRepository({
        runRepository: saved,
        recordTaskWorkspace: (path) => workspaces.push(path),
      });
      await second.open(undefined, taskHead);
      assert.equal(await second.readHead(), taskHead);
      assert.equal(workspaces.at(-1), workspaces[0]);
      await second.sandbox.exec("echo kept > untracked.txt");
      await second.close();

      // Dirty and untracked work stops a later open without being cleaned or discarded.
      const third = makeRunner(["true"]);
      third.adoptRunRepository({
        runRepository: saved,
        recordTaskWorkspace: () => {},
      });
      await assert.rejects(
        third.open(undefined, taskHead),
        /retained untouched/u
      );
      assert.equal(
        await readFile(join(workspaces[0], "untracked.txt"), "utf8"),
        "kept\n"
      );
      assert.equal(
        git(runRepository.repositoryPath, "rev-parse", runRepository.taskRef),
        taskHead
      );
    });
  }
);

test(
  "a read-only readiness runner opens the run repository, denies workspace writes and never touches the source",
  { skip: skipReason() },
  async () => {
    await withNativeRun(async ({ source, head, runRepository, makeRunner }) => {
      const sourceRefs = git(source, "for-each-ref");
      const runner = makeRunner([], { readOnly: true });
      const workspaces = [];
      runner.adoptRunRepository({
        runRepository,
        recordTaskWorkspace: (path) => workspaces.push(path),
      });
      await runner.open(undefined, head);
      assert.ok(workspaces[0].startsWith(`${runRepository.repositoryPath}/`));
      assert.equal(await runner.readHead(), head);
      const write = await runner.sandbox.exec("touch denied-write");
      assert.notEqual(write.exitCode, 0);
      await assert.rejects(readFile(join(workspaces[0], "denied-write")), {
        code: "ENOENT",
      });
      await assert.rejects(readFile(join(source, "denied-write")), {
        code: "ENOENT",
      });
      assert.equal(git(source, "for-each-ref"), sourceRefs);
    });
  }
);
