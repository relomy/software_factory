import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { TestContext } from "node:test";
import { gitChildEnv } from "../../coordinator/git-env.ts";
import { createScratchRepo } from "./scratch-git-repo.ts";

export function directory(t: TestContext, prefix = "mutation-orchestration-") {
  const path = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

export function repository(t: TestContext) {
  const root = directory(t);
  const gitUntrimmed = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: gitChildEnv(),
      encoding: "utf8",
    });
  createScratchRepo(root);
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts/value.mjs"), "export const value = 1;\n");
  gitUntrimmed("add", ".");
  gitUntrimmed("commit", "-qm", "fixture");
  return { root, git: gitUntrimmed };
}

export function pathsRepository(t: TestContext) {
  const fixture = repository(t);
  const { root, git } = fixture;
  mkdirSync(join(root, "coordinator/fixtures"), { recursive: true });
  for (const path of [
    "coordinator/b.mjs",
    "scripts/a.test.mjs",
    "scripts/n.txt",
    "coordinator/fixtures/f.mjs",
    "scripts/[x].mjs",
  ])
    writeFileSync(join(root, path), "export {};\n");
  git("add", ".");
  git("commit", "-qm", "more");
  return fixture;
}
