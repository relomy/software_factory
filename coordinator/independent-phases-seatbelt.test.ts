// Real Sandcastle and Seatbelt, no model, no credentials (a placeholder auth.json satisfies the runner's preflight).
// Skipped where Seatbelt is unusable. The fixture source is this repository's own hook setup (husky, lint-staged,
// oxfmt, oxlint, the commit subject check) and the sandbox's setup is `pnpm install --frozen-lockfile`, which needs the network.
// The runner starts from the source checkout, as the CLI builds it; the engine's phase context moves it into the
// run's independent repository.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { copyHookFixtureFiles } from "./hook-fixture-source.ts";
import { initializeRunRepository } from "./run-repository.ts";
import { resolveCommandLineToolsGit } from "./host-git-tool.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import type { RunRepositoryMetadata } from "./run-repository.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

const repositoryRoot = join(import.meta.dirname, "..");

function skipReason() {
  if (process.platform !== "darwin") return "Seatbelt unavailable";
  try {
    execFileSync(
      "/usr/bin/sandbox-exec",
      ["-p", "(version 1)(allow default)", "/usr/bin/true"],
      { stdio: "ignore" },
    );
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    resolveCommandLineToolsGit();
    return false;
  } catch {
    return "Seatbelt or Command Line Tools Git unavailable";
  }
}

// A source holding this repository's hook files, with husky run on the host as the operator does.
async function sourceWithHuskyOnHost(root: string) {
  const source = join(root, "app");
  createScratchRepo(source);
  await copyHookFixtureFiles(repositoryRoot, source);
  await writeFile(join(source, ".gitignore"), "node_modules/\n.sandcastle/\n");
  git(source, "add", ".");
  // Fixture setup (no hooks exist yet): this is not a hook bypass.
  git(source, "commit", "--quiet", "--no-verify", "-m", "fixture");
  execFileSync(
    process.execPath,
    [join(repositoryRoot, "node_modules/husky/bin.js")],
    { cwd: source, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" },
  );
  return source;
}

// One pnpm store per test file, under this run's isolated TMPDIR, so only the first install is cold. The sandbox's
// HOME is private to each sandbox, so without this every install starts from an empty store. The store lives in the
// cache directory, the one writable mount the sandbox gets; `pnpm install --frozen-lockfile` still resolves and
// verifies against the lockfile and the network is not bypassed, only the downloads are reused.
let sharedCache: string | undefined;
async function sharedCacheDirectory() {
  sharedCache ??= await realpath(
    await mkdtemp(join(tmpdir(), "factory-independent-phases-cache-")),
  );
  return sharedCache;
}
after(async () => {
  if (sharedCache) await rm(sharedCache, { recursive: true, force: true });
});

type Sandbox = NonNullable<SandcastlePhaseRunner["sandbox"]>;

interface NativeRun {
  root: string;
  source: string;
  head: string;
  runRepository: RunRepositoryMetadata;
  makeRunner: (checks: string[], setup?: string[]) => SandcastlePhaseRunner;
  sourceConfigBefore: string;
}

function sandboxOf({ sandbox }: SandcastlePhaseRunner) {
  assert.ok(sandbox);
  return sandbox;
}

async function withNativeRun(body: (run: NativeRun) => Promise<void>) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-independent-phases-")),
  );
  let runner: SandcastlePhaseRunner | undefined;
  try {
    const source = await sourceWithHuskyOnHost(root);
    // Before the run repository and the sandbox hook copy exist: neither may write the source's local config.
    const sourceConfigBefore = git(source, "config", "--list", "--local");
    const head = git(source, "rev-parse", "main");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await chmod(codexHome, 0o700);
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    const recordedRepositories: RunRepositoryMetadata[] = [];
    await initializeRunRepository({
      sourcePath: source,
      startingCommit: head,
      runId: "run-1",
      taskId: "independent-phases",
      taskRef: "refs/heads/factory/independent-phases",
      directory: join(root, "state", "runtime", "independent-phases"),
      git,
      record: (metadata) => {
        recordedRepositories.push({ ...metadata });
      },
    });
    // The first record precedes initialization; the last one is the usable repository.
    const runRepository = recordedRepositories.at(-1);
    assert.ok(runRepository);
    const cacheDirectory = await sharedCacheDirectory();
    const makeRunner = (
      checks: string[],
      setup: string[] = [
        `pnpm install --frozen-lockfile --store-dir ${cacheDirectory}/pnpm-store`,
      ],
    ) =>
      (runner = new SandcastlePhaseRunner({
        task: { id: "independent-phases", request: "x", input: { head } },
        repositoryPath: source,
        branch: "factory/independent-phases",
        model: "none",
        codexHome,
        // Ordered native setup: `pnpm install` runs husky's `prepare`, whose config write the sandbox denies.
        setup,
        checks,
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory,
        runtimeDirectory: join(root, "state", "runtime", "independent-phases"),
      }));
    await body({
      root,
      source,
      head,
      runRepository,
      makeRunner,
      sourceConfigBefore,
    });
  } finally {
    if (runner) await runner.close();
    await rm(root, { recursive: true, force: true });
  }
}

const commit = (subject: string) =>
  `git -c user.name=T -c user.email=t@example.com commit -m '${subject}'`;

// The model sandbox has no host /tmp (ADR 0004), so the hooks here run without it: a staged `debugger;` is
// rejected by lint-staged's oxlint, a bad subject by commit-msg, and a valid commit is formatted by oxfmt.
async function assertModelSandboxHooks(sandbox: Sandbox) {
  await sandbox.exec(`printf 'debugger;\\n' > hooks-probe.ts`);
  await sandbox.exec("git add hooks-probe.ts");
  const lintRejected = await sandbox.exec(commit("feat: add probe file"));
  assert.notEqual(lintRejected.exitCode, 0);
  assert.match(`${lintRejected.stdout}${lintRejected.stderr}`, /no-debugger/u);

  await sandbox.exec(`printf 'export const   a  =  {b:1}\\n' > hooks-probe.ts`);
  await sandbox.exec("git add hooks-probe.ts");
  const rejected = await sandbox.exec(commit("bad subject here"));
  assert.notEqual(rejected.exitCode, 0, rejected.stdout);
  assert.match(
    `${rejected.stdout}${rejected.stderr}`,
    /bad subject "bad subject here"/u,
  );
  const accepted = await sandbox.exec(commit("feat: add probe file"));
  assert.equal(accepted.exitCode, 0, `${accepted.stdout}${accepted.stderr}`);
  // lint-staged ran oxfmt on the staged file before the commit was made.
  assert.equal(
    (await sandbox.exec("git show HEAD:hooks-probe.ts")).stdout,
    "export const a = { b: 1 };\n",
  );
  // The host-side copy is ignored, so it did not dirty the worktree.
  assert.equal((await sandbox.exec("git status --porcelain")).stdout, "");
}

test(
  "checks run in the run repository: source writes are denied, hooks reject and accept commits, source refs stay put",
  { skip: skipReason() },
  async () => {
    await withNativeRun(
      async ({
        source,
        head,
        runRepository,
        makeRunner,
        sourceConfigBefore,
      }) => {
        const sourceBefore = git(source, "for-each-ref");
        const runner = makeRunner([
          `touch '${source}/forbidden' && exit 1 || true`,
          "printf 'export const   a  =  {b:1}\\n' > probe.ts && git add probe.ts",
          `${commit("bad subject here")} && exit 1 || true`,
          commit("feat: add probe file"),
          'test -z "$(git status --porcelain)"',
        ]);
        const recorded: Array<string | undefined> = [];
        const result = await runner.run(
          "checks",
          phaseContext(head, {
            runRepository,
            recordTaskWorkspace: (path: string | undefined) =>
              recorded.push(path),
            checkAttempt: 1,
          }),
        );
        assert.ok(isRecord(result));
        assert.equal(result.result, "passed", JSON.stringify(result));

        // The valid task commit exists in the run repository only, formatted by lint-staged.
        const workspace = recorded[0];
        assert.ok(workspace);
        assert.ok(workspace.startsWith(`${runRepository.repositoryPath}/`));
        const taskHead = git(
          runRepository.repositoryPath,
          "rev-parse",
          runRepository.taskRef,
        );
        assert.notEqual(taskHead, head);
        assert.equal(
          git(runRepository.repositoryPath, "show", `${taskHead}:probe.ts`),
          "export const a = { b: 1 };",
        );
        assert.throws(() =>
          git(source, "cat-file", "-e", `${taskHead}^{commit}`),
        );
        assert.equal(git(source, "for-each-ref"), sourceBefore);
        assert.equal(
          git(source, "config", "--list", "--local"),
          sourceConfigBefore,
        );
        await assert.rejects(readFile(join(source, "forbidden")), {
          code: "ENOENT",
        });
      },
    );
  },
);

test(
  "in the model sandbox, hooks reject and accept commits, the runtime guard tolerates source checkpoint refs, detects forged runtime refs, and a failed phase keeps all work",
  { skip: skipReason() },
  async () => {
    await withNativeRun(
      async ({
        source,
        head,
        runRepository,
        makeRunner,
        sourceConfigBefore,
      }) => {
        const runner = makeRunner(["true"]);
        const workspaces: Array<string | undefined> = [];
        const recordedHooks: unknown[] = [];
        runner.adoptRunRepository({
          runRepository,
          recordTaskWorkspace: (path: string | undefined) =>
            workspaces.push(path),
        });
        await runner.open(undefined, head, {
          recordSandboxHooks: async (outcome) => recordedHooks.push(outcome),
        });
        // The coordinator copied husky's generated hooks into the model sandbox's worktree.
        const [hooks] = recordedHooks;
        assert.ok(isRecord(hooks), JSON.stringify(recordedHooks));
        assert.equal(hooks.outcome, "copied", JSON.stringify(recordedHooks));
        assert.equal(hooks.directory, ".husky/_");
        const guard = await runner.sourceGitGuard();
        await guard.around(async () => {
          git(source, "update-ref", "refs/checkpoints/host", head);
          const result = await sandboxOf(runner).exec(
            "git commit --allow-empty -q -m 'feat: native work'",
          );
          assert.equal(result.exitCode, 0, result.stdout + result.stderr);
        });
        await assertModelSandboxHooks(sandboxOf(runner));
        for (const ref of [
          "refs/checkpoints/forged",
          "refs/tags/forged",
          "refs/stash",
          "refs/heads/forged",
        ])
          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          await assert.rejects(
            guard.around(async () => {
              const result = await sandboxOf(runner).exec(
                `git update-ref ${ref} HEAD`,
              );
              assert.equal(result.exitCode, 0, result.stderr);
            }),
            /git data/u,
          );
        await sandboxOf(runner).exec(
          "echo retained > untracked.txt && echo dirty > package.json",
        );
        // Closing after a failure keeps committed, dirty and untracked work in the run repository.
        await runner.close({ discard: true });
        const [workspace] = workspaces;
        assert.ok(workspace);
        assert.ok(workspace.startsWith(`${runRepository.repositoryPath}/`));
        assert.equal(
          await readFile(join(workspace, "untracked.txt"), "utf8"),
          "retained\n",
        );
        assert.match(git(workspace, "status", "--porcelain"), /package\.json/u);
        assert.equal(
          git(
            runRepository.repositoryPath,
            "rev-parse",
            "refs/checkpoints/forged",
          ),
          git(runRepository.repositoryPath, "rev-parse", runRepository.taskRef),
        );
        assert.equal(git(source, "rev-parse", "refs/checkpoints/host"), head);
        // The hook copy and the run repository left the source's configuration as it was, key for key.
        assert.equal(
          git(source, "config", "--list", "--local"),
          sourceConfigBefore,
        );
        assert.equal(
          git(source, "config", "--get", "core.hooksPath"),
          ".husky/_",
        );
      },
    );
  },
);

test(
  "a new runner reopens the recorded run repository and its preserved workspace at the committed head, and keeps dirty or untracked work",
  { skip: skipReason() },
  async () => {
    await withNativeRun(async ({ head, runRepository, makeRunner }) => {
      const workspaces: Array<string | undefined> = [];
      const first = makeRunner([
        "echo recovered > work.txt && git add work.txt",
        commit("feat: recovered work"),
      ]);
      const firstResult = await first.run(
        "checks",
        phaseContext(head, {
          runRepository,
          recordTaskWorkspace: (path: string | undefined) =>
            workspaces.push(path),
          checkAttempt: 1,
        }),
      );
      assert.ok(isRecord(firstResult));
      assert.equal(firstResult.result, "passed");
      await first.close();
      // What the engine persists after the phase: the saved run's head and workspace.
      const taskHead = git(
        runRepository.repositoryPath,
        "rev-parse",
        runRepository.taskRef,
      );
      assert.notEqual(taskHead, head);
      const [firstWorkspace] = workspaces;
      assert.ok(firstWorkspace);
      const saved = {
        ...runRepository,
        currentHead: taskHead,
        taskWorkspace: firstWorkspace,
      };

      // A fresh runner (a new process) reopens exactly that repository, never the source, at the saved head.
      // The preserved workspace keeps the first run's `node_modules`, so reopens skip the install (slow under load).
      const second = makeRunner(["true"], []);
      second.adoptRunRepository({
        runRepository: saved,
        recordTaskWorkspace: (path: string | undefined) =>
          workspaces.push(path),
      });
      await second.open(undefined, taskHead);
      assert.equal(await second.readHead(), taskHead);
      assert.equal(workspaces.at(-1), firstWorkspace);
      await sandboxOf(second).exec("echo kept > untracked.txt");
      await second.close();

      // Dirty and untracked work stops a later open without being cleaned or discarded.
      const third = makeRunner(["true"], []);
      third.adoptRunRepository({
        runRepository: saved,
        recordTaskWorkspace: () => {},
      });
      await assert.rejects(
        third.open(undefined, taskHead),
        /retained untouched/u,
      );
      assert.equal(
        await readFile(join(firstWorkspace, "untracked.txt"), "utf8"),
        "kept\n",
      );
      assert.equal(
        git(runRepository.repositoryPath, "rev-parse", runRepository.taskRef),
        taskHead,
      );
    });
  },
);
