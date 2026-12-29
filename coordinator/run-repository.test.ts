// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import {
  readFile,
  writeFile,
  stat,
  mkdir,
  realpath,
  rename,
  chmod,
  symlink,
  unlink,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { main } from "./cli.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import type { ExploreFixture, SavedExploreRun } from "./explore-fixtures.ts";
import { report } from "./fixtures/explore.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  reopenRunRepository,
  requireTaskWorkspacePath,
} from "./run-repository.ts";
import { sandboxExecAvailable } from "./test-capabilities.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { fields, text } from "./shape-parsers.ts";

// The checkout `explore` runs against: the third argument of the fixture's command line.
const checkoutOf = (f: ExploreFixture) => {
  const checkout = f.args[2];
  assert.ok(checkout);
  return checkout;
};

// The independent run repository a saved run recorded, with the fields these tests read as text.
const storageOf = (saved: SavedExploreRun) => {
  const storage = fields(saved.runRepository, "runRepository");
  return {
    ...storage,
    status: storage.status,
    taskWorkspace: storage.taskWorkspace,
    runId: text(storage.runId, "runRepository.runId"),
    startingCommit: text(
      storage.startingCommit,
      "runRepository.startingCommit",
    ),
    currentHead: text(storage.currentHead, "runRepository.currentHead"),
    repositoryPath: text(
      storage.repositoryPath,
      "runRepository.repositoryPath",
    ),
  };
};

test("Explore executes from durable independent storage pinned before source movement", async (t) => {
  const f = await exploreFixture(t);
  const source = checkoutOf(f);
  await writeFile(join(source, "tracked.txt"), "clean pinned contents\n");
  git(source, "add", "tracked.txt");
  git(source, "commit", "-m", "tracked input");
  f.head = git(source, "rev-parse", "HEAD");
  await writeFile(join(source, "tracked.txt"), "caller edits\n");
  await writeFile(join(source, "untracked"), "private caller work");
  f.dependencies.createExploreGithub = async () => {
    git(source, "commit", "--allow-empty", "-m", "moved source");
    return f.github;
  };
  f.dependencies.createPhaseRunner = async (options, task) => {
    const state = await f.saved();
    const storage = storageOf(state);
    assert.equal(storage.runId, task.id);
    assert.equal(storage.startingCommit, f.head);
    assert.equal(storage.currentHead, f.head);
    assert.equal(options.repositoryPath, storage.repositoryPath);
    assert.notEqual(
      await realpath(
        resolve(
          options.repositoryPath,
          git(options.repositoryPath, "rev-parse", "--git-common-dir"),
        ),
      ),
      await realpath(
        resolve(source, git(source, "rev-parse", "--git-common-dir")),
      ),
    );
    assert.equal(git(options.repositoryPath, "rev-parse", "HEAD"), f.head);
    assert.equal(git(options.repositoryPath, "status", "--porcelain"), "");
    assert.equal(
      await readFile(join(options.repositoryPath, "tracked.txt"), "utf8"),
      "clean pinned contents\n",
    );
    const objects = resolve(
      options.repositoryPath,
      git(options.repositoryPath, "rev-parse", "--git-path", "objects"),
    );
    await assert.rejects(readFile(join(objects, "info", "alternates")), {
      code: "ENOENT",
    });
    const loose = join(objects, f.head.slice(0, 2), f.head.slice(2));
    // Fetch may pack objects; fsck must work with the source unavailable either way.
    await stat(loose).then(
      (entry) => assert.equal(entry.nlink, 1),
      () => {},
    );
    return {
      async run() {
        return report;
      },
    };
  };
  assert.equal(await main(f.args, f.dependencies), 0);
});

test(
  "native independent Explore denies source writes, guards runtime refs and retains failed work for reopen",
  {
    skip: process.platform !== "darwin" || !sandboxExecAvailable(),
  },
  async (t) => {
    const f = await exploreFixture(t);
    const source = await realpath(checkoutOf(f));
    await mkdir(join(source, ".hooks"));
    await writeFile(
      join(source, ".hooks", "commit-msg"),
      '#!/bin/sh\ncase "$(cat "$1")" in feat:*) exit 0;; *) exit 1;; esac\n',
    );
    await chmod(join(source, ".hooks", "commit-msg"), 0o755);
    await writeFile(join(source, "tracked.txt"), "original\n");
    git(source, "add", ".hooks", "tracked.txt");
    git(source, "commit", "-m", "feat: hook fixture");
    git(source, "config", "core.hooksPath", ".hooks");
    f.head = git(source, "rev-parse", "HEAD");
    const home = join(source, "auth");
    await mkdir(home, { mode: 0o700 });
    await writeFile(join(home, "auth.json"), "{}", { mode: 0o600 });
    f.dependencies.createPhaseRunner = async (
      options,
      task,
      directory,
      checks,
      setup,
      correlation,
    ) => {
      assert.ok("runRepository" in options);
      const runner = new SandcastlePhaseRunner({
        task,
        repositoryPath: options.repositoryPath,
        branch: options.branch,
        model: "none",
        codexHome: home,
        checks: [],
        exploration: true,
        runId: correlation.runId,
        runRepository: options.runRepository,
        recordTaskWorkspace: correlation.recordTaskWorkspace,
        diagnosticsDirectory: join(directory, "diagnostics", task.id),
        cacheDirectory: join(directory, "cache", task.id),
        runtimeDirectory: join(directory, "runtime", task.id),
      });
      const sandboxOf = () => {
        assert.ok(runner.sandbox);
        return runner.sandbox;
      };
      return {
        async run() {
          await runner.open(undefined, f.head);
          const guard = await runner.sourceGitGuard();
          const denied = await sandboxOf().exec(`touch '${source}/forbidden'`);
          assert.notEqual(denied.exitCode, 0);
          assert.match(
            denied.stderr,
            /Operation not permitted|Permission denied/,
          );
          const invalid = await sandboxOf().exec(
            "git -c user.name=T -c user.email=t@example.com commit --allow-empty -m invalid",
          );
          assert.notEqual(
            invalid.exitCode,
            0,
            "required commit hook must reject invalid subject",
          );
          await guard.around(async () => {
            git(source, "update-ref", "refs/checkpoints/host", f.head);
            const result = await sandboxOf().exec(
              "git -c user.name=T -c user.email=t@example.com commit --allow-empty -m 'feat: native work'",
            );
            assert.equal(result.exitCode, 0, result.stderr);
          });
          for (const ref of [
            "refs/checkpoints/forged",
            "refs/tags/forged",
            "refs/stash",
            "refs/heads/forged",
          ]) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
            await assert.rejects(
              guard.around(async () => {
                const result = await sandboxOf().exec(
                  `git update-ref ${ref} HEAD`,
                );
                assert.equal(result.exitCode, 0, result.stderr);
              }),
              /git.*changed|git.*change/iu,
            );
          }
          const result = await sandboxOf().exec(
            "echo retained > untracked.txt && echo dirty > tracked.txt",
          );
          assert.equal(result.exitCode, 0, result.stderr);
          throw new Error("intentional native failure");
        },
        close: (callOptions) => runner.close(callOptions),
      };
    };
    assert.equal(await main(f.args, f.dependencies), 1);
    const state = await f.saved();
    assert.match(text(state.error, "error"), /intentional native failure/);
    const storage = storageOf(state);
    const taskWorkspace = text(
      storage.taskWorkspace,
      "runRepository.taskWorkspace",
    );
    assert.equal(
      await readFile(join(taskWorkspace, "untracked.txt"), "utf8"),
      "retained\n",
    );
    assert.equal(
      await readFile(join(taskWorkspace, "tracked.txt"), "utf8"),
      "dirty\n",
    );
    assert.equal(
      git(storage.repositoryPath, "rev-parse", "refs/checkpoints/forged"),
      storage.currentHead,
    );
    assert.notEqual(storage.currentHead, f.head);
    // Reopen must not consult source storage.
    await rename(join(source, ".git"), join(source, "saved-source-git"));
    assert.equal(
      reopenRunRepository(storage, { git }).currentHead,
      storage.currentHead,
    );
    assert.throws(
      () => reopenRunRepository({ ...storage, currentHead: f.head }, { git }),
      /recorded task head differs/,
    );
    const alternates = join(
      storage.repositoryPath,
      ".git",
      "objects",
      "info",
      "alternates",
    );
    await writeFile(alternates, "/unavailable/objects\n");
    assert.throws(
      () => reopenRunRepository(storage, { git }),
      /shared object dependencies/,
    );
    await unlink(alternates);
    const objects = join(storage.repositoryPath, ".git", "objects");
    await rename(objects, `${objects}-retained`);
    await symlink(`${objects}-retained`, objects);
    assert.throws(
      () => reopenRunRepository(storage, { git }),
      /linked object storage/,
    );
    await unlink(objects);
    await rename(`${objects}-retained`, objects);
    await writeFile(
      join(storage.repositoryPath, ".git", "factory-owner.json"),
      "{}",
    );
    assert.throws(
      () => reopenRunRepository(storage, { git }),
      /ownership mismatch/,
    );
    assert.equal(
      await readFile(join(taskWorkspace, "untracked.txt"), "utf8"),
      "retained\n",
    );
    // A missing workspace or repository is an actionable validation failure naming the retained storage.
    await rename(taskWorkspace, `${taskWorkspace}-moved`);
    assert.throws(
      () => reopenRunRepository(storage, { git }),
      /Run repository validation failed at .*: .*storage retained/,
    );
    await rename(`${taskWorkspace}-moved`, taskWorkspace);
    await rename(storage.repositoryPath, `${storage.repositoryPath}-moved`);
    assert.throws(
      () => reopenRunRepository(storage, { git }),
      /Run repository validation failed at .*: .*storage retained/,
    );
  },
);

test("unavailable explicit starting commits fail before invocation without substituting HEAD", async (t) => {
  const f = await exploreFixture(t);
  f.args.push("--starting-commit", "a".repeat(40));
  f.dependencies.createPhaseRunner = async () =>
    assert.fail("model must not be invoked");
  assert.equal(await main(f.args, f.dependencies), 1);
  const state = await f.saved();
  assert.equal(state.startingCommit, "a".repeat(40));
  assert.equal(state.terminationReason, "repository-initialization-failure");
  assert.match(text(state.error, "error"), /git.*cat-file/s);
  assert.equal(f.published.length, 0);
});

test("shallow inputs fail before invocation and preserve caller work", async (t) => {
  const f = await exploreFixture(t);
  await writeFile(join(checkoutOf(f), ".git", "shallow"), `${f.head}\n`);
  await writeFile(join(checkoutOf(f), "untracked"), "keep");
  f.dependencies.createPhaseRunner = async () =>
    assert.fail("model must not be invoked");
  assert.equal(await main(f.args, f.dependencies), 1);
  assert.match(text((await f.saved()).error, "error"), /complete non-bare/);
  assert.equal(
    await readFile(join(checkoutOf(f), "untracked"), "utf8"),
    "keep",
  );
});

test("unreproducible hooks retain initialized storage and actionable intent before model invocation", async (t) => {
  const f = await exploreFixture(t);
  git(checkoutOf(f), "config", "core.hooksPath", "/unavailable/external-hooks");
  f.dependencies.createPhaseRunner = async () =>
    assert.fail("model must not be invoked");
  assert.equal(await main(f.args, f.dependencies), 1);
  const state = await f.saved();
  assert.match(
    text(state.error, "error"),
    /repository-relative hooks; storage retained/,
  );
  assert.equal(storageOf(state).status, "initializing");
  assert.equal(
    git(storageOf(state).repositoryPath, "rev-parse", "HEAD"),
    f.head,
  );
  await stat(
    join(storageOf(state).repositoryPath, ".git", "factory-owner.json"),
  );
});

test("a task worktree with no path cannot be recorded as the task workspace", () => {
  assert.equal(
    requireTaskWorkspacePath("/run/repository/workspace"),
    "/run/repository/workspace",
  );
  assert.throws(
    () => requireTaskWorkspacePath(undefined),
    /the task worktree has no path/,
  );
});
