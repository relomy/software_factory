// Shared by ratchet CLI tests that need a scratch repository.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  exemptCopiedAssertions,
  lintFixturePaths,
} from "../../coordinator/hook-fixture-source.ts";
import { createScratchRepo, git as gitIn } from "./scratch-git-repo.ts";

export function ok(result: { status: number | null; stderr: string }) {
  assert.equal(result.status, 0, result.stderr);
}

// The ratchet CLI under test runs oxlint on one thread: the same diagnostics for
// about half the CPU on these small fixtures (see `oxlintThreadArgs`). Production
// lint, the hook and CI do not set it.
//
// It also drops the variables that name the comparison base: a factory sandbox sets
// FACTORY_DIFF_BASE to a commit a fixture repository does not have.
export const withoutBaseVariables = (
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => {
  const copy = { ...env };
  delete copy.RATCHET_BASE_REF;
  delete copy.FACTORY_DIFF_BASE;
  return copy;
};

export const singleThreadedOxlint = {
  ...withoutBaseVariables(),
  RATCHET_OXLINT_THREADS: "1",
};

export const root = join(import.meta.dirname, "..", "..");
export const allowance = "scripts/ratchet-allowance.json";
export const rule = "test/count";
export const entries = (files: Record<string, Record<string, number>>) =>
  JSON.stringify(files);
export const listed = entries({ "big.ts": { [rule]: 1 } });

// Comment-only content keeps the generic fixture free of lint diagnostics.
export const lines = (n: number, tag = "line") => `// ${tag}\n`.repeat(n);
export const grew = (from: number, to: number, file = "big.ts") =>
  new RegExp(
    `${file}:1:1: ${rule.replace(/[()]/g, "\\$&")}: grew from ${from} to ${to} lines`,
  );

// A scratch repository with a comment-only source file and a base Allowance.
export function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "ratchet-count-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => gitIn(cwd, ...args);
  const write = (path: string, content: string) =>
    writeFileSync(join(cwd, path), content);
  mkdirSync(join(cwd, "scripts"));
  for (const path of [
    ".oxlintrc.json",
    "tsconfig.scripts.json",
    "scripts/tsconfig.json",
    "package.json",
    "scripts/package.json",
    ...lintFixturePaths(root),
  ]) {
    copyFileSync(join(root, path), join(cwd, path));
  }
  exemptCopiedAssertions(cwd, root);
  symlinkSync(join(root, "node_modules"), join(cwd, "node_modules"));
  createScratchRepo(cwd);
  write(allowance, listed);
  write("big.ts", lines(301));
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["scripts/ratchet-cli.ts", ...args], {
      cwd,
      encoding: "utf8",
      env: singleThreadedOxlint,
    });
  return { cwd, git, write, run, base: git("rev-parse", "HEAD") };
}
