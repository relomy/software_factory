// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  containsPath,
  discardTaskWorkspace,
  taskWorktreeRoot,
} from "./run-repository.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

// A repository with one commit, and a task worktree under Sandcastle's worktree root.
async function repositoryWithWorktree(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "factory-discard-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repositoryPath = createScratchRepo(join(root, "repository"));
  await writeFile(join(repositoryPath, "f.txt"), "one\n");
  git(repositoryPath, "add", ".");
  git(repositoryPath, "commit", "-q", "-m", "one");
  git(repositoryPath, "branch", "task");
  const workspace = join(taskWorktreeRoot(repositoryPath), "task");
  await mkdir(taskWorktreeRoot(repositoryPath), { recursive: true });
  git(repositoryPath, "worktree", "add", workspace, "task");
  return { root, repositoryPath, workspace };
}

test("a task worktree under the worktree root is removed and its branch stays", async (t) => {
  const { repositoryPath, workspace } = await repositoryWithWorktree(t);
  discardTaskWorkspace({ repositoryPath, taskWorkspace: workspace });
  assert.equal(existsSync(workspace), false);
  assert.match(git(repositoryPath, "branch", "--list", "task"), /task/);
});

test("a registered worktree inside the repository but outside the worktree root is left alone", async (t) => {
  const { repositoryPath } = await repositoryWithWorktree(t);
  git(repositoryPath, "branch", "other");
  const elsewhere = join(repositoryPath, "src");
  git(repositoryPath, "worktree", "add", elsewhere, "other");
  discardTaskWorkspace({ repositoryPath, taskWorkspace: elsewhere });
  assert.ok(existsSync(join(elsewhere, "f.txt")));
  discardTaskWorkspace({ repositoryPath, taskWorkspace: repositoryPath });
  assert.ok(existsSync(join(repositoryPath, ".git")));
});

test("a workspace that is already gone, or no run repository, is nothing to do", async (t) => {
  const { repositoryPath, workspace } = await repositoryWithWorktree(t);
  await rm(workspace, { recursive: true });
  discardTaskWorkspace({ repositoryPath, taskWorkspace: workspace });
  discardTaskWorkspace(undefined);
});

test("a repository that is already gone is nothing to do, and any other failure surfaces", async (t) => {
  const { repositoryPath, root } = await repositoryWithWorktree(t);
  discardTaskWorkspace({
    repositoryPath: join(root, "missing"),
    taskWorkspace: join(root, "missing", ".sandcastle", "worktrees", "task"),
  });
  const file = join(root, "a-file");
  await writeFile(file, "x");
  assert.throws(() =>
    discardTaskWorkspace({ repositoryPath: file, taskWorkspace: undefined }),
  );
  assert.ok(existsSync(repositoryPath));
});

test("a git failure to remove the worktree surfaces, in any locale", async (t) => {
  const { repositoryPath, workspace } = await repositoryWithWorktree(t);
  git(repositoryPath, "worktree", "lock", workspace);
  assert.throws(
    () => discardTaskWorkspace({ repositoryPath, taskWorkspace: workspace }),
    /lock/iu,
  );
  assert.ok(existsSync(workspace));
});

test("containsPath is true for the path and its children, and false for a sibling, a parent and another root", () => {
  assert.ok(containsPath("/a/b", "/a/b"));
  assert.ok(containsPath("/a/b", "/a/b/c"));
  assert.ok(containsPath("/a/b", "/a/b/..x"));
  assert.ok(containsPath("/a/b", "/a/b/..x/y"));
  assert.ok(!containsPath("/a/b", "/a/b/../c"));
  assert.ok(!containsPath("/a/b", "/a"));
  assert.ok(!containsPath("/a/b", "/c"));
});
