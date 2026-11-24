// Shared by the count-check CLI tests: a real repository whose base commit
// lists `big.ts` and which the ratchet-cli front end runs in.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
import { ratchetModulePaths } from "../../coordinator/hook-fixture-source.mjs";
import { createScratchRepo } from "./scratch-git-repo.ts";

export function ok(result: { status: number | null; stderr: string }) {
  assert.equal(result.status, 0, result.stderr);
}

export const root = join(import.meta.dirname, "..", "..");
export const allowance = "scripts/ratchet-allowance.json";
export const rule = "eslint(max-lines)";
// The copied portability plugin is tracked JavaScript, so it keeps its entry.
export const portability = {
  "scripts/test-portability.mjs": { "typescript-only": 1 },
};
export const entries = (files: Record<string, Record<string, number>>) =>
  JSON.stringify({ ...portability, ...files });
export const listed = entries({ "big.ts": { [rule]: 1 } });

// Comment lines count toward max-lines, and break no other rule.
export const lines = (n: number, tag = "line") => `// ${tag}\n`.repeat(n);
export const grew = (from: number, to: number, file = "big.ts") =>
  new RegExp(
    `${file}:1:1: ${rule.replace(/[()]/g, "\\$&")}: grew from ${from} to ${to} lines`
  );

// A repository whose base commit lists `big.ts` (301 lines) in the Allowance
// and which origin/main points at, so the default check compares with it.
export function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "ratchet-count-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ],
      { cwd, encoding: "utf8" }
    ).trim();
  const write = (path: string, content: string) =>
    writeFileSync(join(cwd, path), content);
  mkdirSync(join(cwd, "scripts"));
  for (const path of [
    ".oxlintrc.json",
    "tsconfig.scripts.json",
    "scripts/tsconfig.json",
    "package.json",
    "scripts/package.json",
    "scripts/test-portability.mjs",
    ...ratchetModulePaths(root),
  ]) {
    copyFileSync(join(root, path), join(cwd, path));
  }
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
    });
  return { cwd, git, write, run, base: git("rev-parse", "HEAD") };
}
