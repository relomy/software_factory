import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openSourceGitGuard } from "./source-git-guard.mjs";

const run = (cwd, ...args) =>
  execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    { encoding: "utf8" }
  ).trim();

// A throwaway source repo on `main` with a second commit available, and the guard watching it for `factory/t`.
async function withGuard(body) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "source-guard-")));
  try {
    const repo = join(root, "app");
    run(root, "init", "--quiet", "--initial-branch=main", repo);
    run(repo, "commit", "--quiet", "--allow-empty", "-m", "one");
    run(repo, "commit", "--quiet", "--allow-empty", "-m", "two");
    run(repo, "branch", "factory/t", "main");
    const guard = await openSourceGitGuard({
      git: (args) => run(repo, ...args),
      taskBranch: "factory/t",
    });
    await body({ repo, guard });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const changesDuring = async (guard, change) => {
  try {
    await guard.around(change);
  } catch (error) {
    return error.sourceGitChanges;
  }
  return [];
};

test("moving the task branch and leaving everything else alone is not a change", async () => {
  await withGuard(async ({ repo, guard }) => {
    const changes = await changesDuring(guard, async () =>
      run(repo, "update-ref", "refs/heads/factory/t", "main~1")
    );
    assert.deepEqual(changes, []);
  });
});

test("around returns the guarded work's value when nothing else changed", async () => {
  await withGuard(async ({ guard }) => {
    assert.equal(await guard.around(async () => "done"), "done");
  });
});

test("a forced move of another branch is reported with both ids", async () => {
  await withGuard(async ({ repo, guard }) => {
    const old = run(repo, "rev-parse", "main");
    const target = run(repo, "rev-parse", "main~1");
    const changes = await changesDuring(guard, async () =>
      run(repo, "update-ref", "refs/heads/main", target)
    );
    assert.deepEqual(changes, [`refs/heads/main: ${old} -> ${target}`]);
  });
});

test("created and deleted refs are reported, including tags", async () => {
  await withGuard(async ({ repo, guard }) => {
    const main = run(repo, "rev-parse", "main");
    run(repo, "branch", "doomed", "main");
    const changes = await changesDuring(guard, async () => {
      run(repo, "tag", "v1", "main");
      run(repo, "branch", "-D", "doomed");
    });
    assert.deepEqual(changes.sort(), [
      `refs/heads/doomed: deleted (was ${main})`,
      `refs/tags/v1: created at ${main}`,
    ]);
  });
});

test("redirecting HEAD is reported", async () => {
  await withGuard(async ({ repo, guard }) => {
    const changes = await changesDuring(guard, async () =>
      run(repo, "symbolic-ref", "HEAD", "refs/heads/factory/t")
    );
    assert.deepEqual(changes, [
      'HEAD: "ref: refs/heads/main" -> "ref: refs/heads/factory/t"',
    ]);
  });
});

test("a line added to packed-refs is reported", async () => {
  await withGuard(async ({ repo, guard }) => {
    const path = join(repo, ".git", "packed-refs");
    const changes = await changesDuring(guard, async () =>
      writeFile(path, "# probe\n")
    );
    assert.deepEqual(changes, [
      "refs: unreadable after the phase (fatal: unexpected line in .git/packed-refs: # probe)",
      "packed-refs: created",
      "packed-refs: + # probe",
    ]);
  });
});

test("a phase that throws after changing the source reports the change, not its own error", async () => {
  await withGuard(async ({ repo, guard }) => {
    await assert.rejects(
      guard.around(async () => {
        run(repo, "tag", "v1", "main");
        throw new Error("model crashed");
      }),
      (error) =>
        error.sourceGitChanges.length === 1 &&
        /model crashed/.test(error.cause.message) &&
        /source repository's git data/.test(error.message)
    );
  });
});

test("a phase that throws without touching the source keeps its own error", async () => {
  await withGuard(async ({ guard }) => {
    await assert.rejects(
      guard.around(async () => {
        throw new Error("model crashed");
      }),
      /^Error: model crashed$/
    );
  });
});

test("the read-only mounts cover the source git dir's HEAD, packed-refs and description, skipping files that do not exist", async () => {
  await withGuard(async ({ repo, guard }) => {
    const gitDir = join(repo, ".git");
    const mounts = (g) =>
      g.readOnlyMounts.map(({ hostPath, sandboxPath, readonly }) => {
        assert.equal(hostPath, sandboxPath);
        assert.equal(readonly, true);
        return hostPath;
      });
    // Sandcastle rejects a mount whose host path is missing, so a repository without packed-refs gets two.
    assert.deepEqual(mounts(guard), [
      join(gitDir, "HEAD"),
      join(gitDir, "description"),
    ]);
    run(repo, "pack-refs", "--all");
    const packed = await openSourceGitGuard({
      git: (args) => run(repo, ...args),
      taskBranch: "factory/t",
    });
    assert.deepEqual(mounts(packed), [
      join(gitDir, "HEAD"),
      join(gitDir, "packed-refs"),
      join(gitDir, "description"),
    ]);
  });
});
