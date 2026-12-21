// The repository snapshot reports `git status --porcelain` as it is, so a path keeps its first letter.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { captureRepositorySnapshot } from "./host-git-tool.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

async function repository(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "host-git-tool-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  createScratchRepo(root);
  return root;
}

test("an unstaged edit keeps its leading space, so the first changed path keeps its first letter", async (t) => {
  const root = await repository(t);
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "a.ts"), "export const a = 1;\n");
  git(root, "add", "src/a.ts");
  git(root, "commit", "-q", "-m", "add a");
  await writeFile(join(root, "src", "a.ts"), "export const a = 2;\n");
  const snapshot = await captureRepositorySnapshot(root, "git");
  assert.deepEqual(snapshot.changedPaths, [
    { status: " M", path: "src/a.ts", kind: "tracked-change" },
  ]);
});
