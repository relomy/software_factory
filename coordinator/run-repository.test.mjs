// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
import { main } from "./cli.mjs";
import { exploreFixture, report } from "./fixtures/explore.mjs";
import { SandcastlePhaseRunner } from "./sandcastle-runner.mjs";
import { reopenRunRepository } from "./run-repository.mjs";
import { sandboxExecAvailable } from "./test-capabilities.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

test("Explore executes from durable independent storage pinned before source movement", async (t) => {
  const f = await exploreFixture(t);
  const source = f.args[2];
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
    const storage = state.runRepository;
    assert.equal(storage.runId, task.id);
    assert.equal(storage.startingCommit, f.head);
    assert.equal(storage.currentHead, f.head);
    assert.equal(options.repositoryPath, storage.repositoryPath);
    assert.notEqual(
      await realpath(
        resolve(
          options.repositoryPath,
          git(options.repositoryPath, "rev-parse", "--git-common-dir")
        )
      ),
      await realpath(
        resolve(source, git(source, "rev-parse", "--git-common-dir"))
      )
    );
    assert.equal(git(options.repositoryPath, "rev-parse", "HEAD"), f.head);
    assert.equal(git(options.repositoryPath, "status", "--porcelain"), "");
    assert.equal(
      await readFile(join(options.repositoryPath, "tracked.txt"), "utf8"),
      "clean pinned contents\n"
    );
    const objects = resolve(
      options.repositoryPath,
      git(options.repositoryPath, "rev-parse", "--git-path", "objects")
    );
    await assert.rejects(readFile(join(objects, "info", "alternates")), {
      code: "ENOENT",
    });
    const loose = join(objects, f.head.slice(0, 2), f.head.slice(2));
    // Fetch may pack objects; fsck must work with the source unavailable either way.
    await stat(loose).then(
      (entry) => assert.equal(entry.nlink, 1),
      () => {}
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
    const source = await realpath(f.args[2]);
    await mkdir(join(source, ".hooks"));
    await writeFile(
      join(source, ".hooks", "commit-msg"),
      '#!/bin/sh\ncase "$(cat "$1")" in feat:*) exit 0;; *) exit 1;; esac\n'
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
      correlation
    ) => {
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
      return {
        async run() {
          await runner.open(undefined, f.head);
          const guard = await runner.sourceGitGuard();
          const denied = await runner.sandbox.exec(
            `touch '${source}/forbidden'`
          );
          assert.notEqual(denied.exitCode, 0);
          assert.match(
            denied.stderr,
            /Operation not permitted|Permission denied/
          );
          const invalid = await runner.sandbox.exec(
            "git -c user.name=T -c user.email=t@example.com commit --allow-empty -m invalid"
          );
          assert.notEqual(
            invalid.exitCode,
            0,
            "required commit hook must reject invalid subject"
          );
          await guard.around(async () => {
            git(source, "update-ref", "refs/checkpoints/host", f.head);
            const result = await runner.sandbox.exec(
              "git -c user.name=T -c user.email=t@example.com commit --allow-empty -m 'feat: native work'"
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
                const result = await runner.sandbox.exec(
                  `git update-ref ${ref} HEAD`
                );
                assert.equal(result.exitCode, 0, result.stderr);
              }),
              /git.*changed|git.*change/iu
            );
          }
          const result = await runner.sandbox.exec(
            "echo retained > untracked.txt && echo dirty > tracked.txt"
          );
          assert.equal(result.exitCode, 0, result.stderr);
          throw new Error("intentional native failure");
        },
        close: (callOptions) => runner.close(callOptions),
      };
    };
    assert.equal(await main(f.args, f.dependencies), 1);
    const state = await f.saved();
    assert.match(state.error, /intentional native failure/);
    const storage = state.runRepository;
    assert.equal(
      await readFile(join(storage.taskWorkspace, "untracked.txt"), "utf8"),
      "retained\n"
    );
    assert.equal(
      await readFile(join(storage.taskWorkspace, "tracked.txt"), "utf8"),
      "dirty\n"
    );
    assert.equal(
      git(storage.repositoryPath, "rev-parse", "refs/checkpoints/forged"),
      storage.currentHead
    );
    assert.notEqual(storage.currentHead, f.head);
    // Reopen must not consult source storage.
    await rename(join(source, ".git"), join(source, "saved-source-git"));
    assert.equal(
      reopenRunRepository(storage, { git }).currentHead,
      storage.currentHead
    );
    assert.throws(
      () => reopenRunRepository({ ...storage, currentHead: f.head }, { git }),
      /recorded task head differs/
    );
    const alternates = join(
      storage.repositoryPath,
      ".git",
      "objects",
      "info",
      "alternates"
    );
    await writeFile(alternates, "/unavailable/objects\n");
    assert.throws(
      () => reopenRunRepository(storage, { git }),
      /shared object dependencies/
    );
    await unlink(alternates);
    const objects = join(storage.repositoryPath, ".git", "objects");
    await rename(objects, `${objects}-retained`);
    await symlink(`${objects}-retained`, objects);
    assert.throws(
      () => reopenRunRepository(storage, { git }),
      /linked object storage/
    );
    await unlink(objects);
    await rename(`${objects}-retained`, objects);
    await writeFile(
      join(storage.repositoryPath, ".git", "factory-owner.json"),
      "{}"
    );
    assert.throws(
      () => reopenRunRepository(storage, { git }),
      /ownership mismatch/
    );
    assert.equal(
      await readFile(join(storage.taskWorkspace, "untracked.txt"), "utf8"),
      "retained\n"
    );
    // A missing workspace or repository is an actionable validation failure naming the retained storage.
    await rename(storage.taskWorkspace, `${storage.taskWorkspace}-moved`);
    assert.throws(
      () => reopenRunRepository(storage, { git }),
      /Run repository validation failed at .*: .*storage retained/
    );
    await rename(`${storage.taskWorkspace}-moved`, storage.taskWorkspace);
    await rename(storage.repositoryPath, `${storage.repositoryPath}-moved`);
    assert.throws(
      () => reopenRunRepository(storage, { git }),
      /Run repository validation failed at .*: .*storage retained/
    );
  }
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
  assert.match(state.error, /git.*cat-file/s);
  assert.equal(f.published.length, 0);
});

test("shallow inputs fail before invocation and preserve caller work", async (t) => {
  const f = await exploreFixture(t);
  await writeFile(join(f.args[2], ".git", "shallow"), `${f.head}\n`);
  await writeFile(join(f.args[2], "untracked"), "keep");
  f.dependencies.createPhaseRunner = async () =>
    assert.fail("model must not be invoked");
  assert.equal(await main(f.args, f.dependencies), 1);
  assert.match((await f.saved()).error, /complete non-bare/);
  assert.equal(await readFile(join(f.args[2], "untracked"), "utf8"), "keep");
});

test("unreproducible hooks retain initialized storage and actionable intent before model invocation", async (t) => {
  const f = await exploreFixture(t);
  git(f.args[2], "config", "core.hooksPath", "/unavailable/external-hooks");
  f.dependencies.createPhaseRunner = async () =>
    assert.fail("model must not be invoked");
  assert.equal(await main(f.args, f.dependencies), 1);
  const state = await f.saved();
  assert.match(state.error, /repository-relative hooks; storage retained/);
  assert.equal(state.runRepository.status, "initializing");
  assert.equal(
    git(state.runRepository.repositoryPath, "rev-parse", "HEAD"),
    f.head
  );
  await stat(
    join(state.runRepository.repositoryPath, ".git", "factory-owner.json")
  );
});
