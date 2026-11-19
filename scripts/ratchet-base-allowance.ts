// Reads the allowance at the merge-base so checked-in allowance changes can
// only tighten the ratchet. Repositories without remotes use their starting
// commit, as factory run repositories are deliberately remote-free.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Allowance } from "./ratchet.ts";

export class BaseAllowanceError extends Error {}

export function readBaseAllowance(options: {
  root: string;
  baseRef?: string;
  startingCommit?: string;
}): Allowance {
  const git = gitFor(options.root);
  const base = resolveBase(options, git);
  if (!base)
    return JSON.parse(
      readFileSync(allowancePath(options.root), "utf8")
    ) as Allowance;
  let serialized: string;
  try {
    serialized = git(["show", `${base}:scripts/ratchet-allowance.json`]);
  } catch {
    return {};
  }
  const parsed: unknown = JSON.parse(serialized);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("base ratchet allowance must be an object of files");
  }
  return parsed as Allowance;
}

export function readRenames(options: {
  root: string;
  baseRef?: string;
  startingCommit?: string;
}): { from: string; to: string }[] {
  const git = gitFor(options.root);
  let base: string | undefined;
  try {
    base = resolveBase(options, git);
  } catch (error) {
    if (error instanceof BaseAllowanceError) throw error;
    throw renameFailure();
  }
  if (!base) return [];
  try {
    return git(["diff", "-M", "--name-status", base])
      .split("\n")
      .flatMap((line) => {
        const match = /^R\d+\t([^\t]+)\t([^\t]+)$/.exec(line);
        return match ? [{ from: match[1]!, to: match[2]! }] : [];
      });
  } catch {
    throw renameFailure();
  }
}

function renameFailure(): BaseAllowanceError {
  return new BaseAllowanceError(
    "ratchet: cannot detect renames from the merge-base; ensure the new file is staged and history is available"
  );
}

function gitFor(root: string) {
  return (args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function resolveBase(
  options: { baseRef?: string; startingCommit?: string },
  git: (args: string[]) => string
): string | undefined {
  let starting = options.startingCommit;
  try {
    starting ??= git(["rev-parse", "HEAD"]);
  } catch {
    return undefined;
  }
  if (!git(["remote"])) return starting;
  const baseRef = options.baseRef ?? "origin/main";
  try {
    return git(["merge-base", starting, baseRef]);
  } catch {
    throw new BaseAllowanceError(
      `ratchet: cannot find a merge-base with ${baseRef}; fetch history (git fetch --unshallow origin) or set RATCHET_BASE_REF to a ref that exists`
    );
  }
}

function allowancePath(root: string): string {
  return join(root, "scripts", "ratchet-allowance.json");
}
