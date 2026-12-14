// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import {
  hostGit,
  hostGitPassthroughStderr,
  repositorySlug,
} from "./host-git.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

async function repository(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "host-git-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  createScratchRepo(root);
  return root;
}

test("repository slug comes from a GitHub origin and rejects other hosts", async (t) => {
  const root = await repository(t);
  hostGit(root, "remote", "add", "origin", "git@github.com:owner/project.git");
  assert.equal(repositorySlug(root), "owner/project");
  hostGit(
    root,
    "remote",
    "set-url",
    "origin",
    "https://example.com/owner/project.git",
  );
  assert.throws(() => repositorySlug(root), /GitHub/i);
});

for (const [name, run] of [
  ["hostGit", hostGit],
  ["hostGitPassthroughStderr", hostGitPassthroughStderr],
] as const) {
  test(`${name} trims output and runs in the given cwd`, async (t) => {
    const root = await repository(t);
    assert.equal(run(root, "rev-parse", "--show-toplevel"), root);
  });

  test(`${name} ignores inherited repository-locating variables`, async (t) => {
    const root = await repository(t);
    const other = await repository(t);
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other, ".git");
    t.after(() => {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    });
    assert.equal(run(root, "rev-parse", "--show-toplevel"), root);
  });

  test(`${name} throws on a non-zero exit with stderr available`, async (t) => {
    const root = await repository(t);
    assert.throws(
      () => run(root, "rev-parse", "--verify", "refs/heads/missing"),
      (error: { status: number | null; stderr: string }) =>
        error.status !== 0 && /fatal|Needed a single/.test(error.stderr),
    );
  });
}
