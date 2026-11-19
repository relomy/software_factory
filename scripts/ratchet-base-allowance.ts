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
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: options.root, encoding: "utf8" }).trim();
  let startingCommit = options.startingCommit;
  if (!startingCommit) {
    try {
      startingCommit = git(["rev-parse", "HEAD"]);
    } catch {
      return JSON.parse(
        readFileSync(allowancePath(options.root), "utf8")
      ) as Allowance;
    }
  }
  const remotes = git(["remote"]);
  const baseRef = options.baseRef ?? "origin/main";
  let base = startingCommit;
  if (remotes) {
    try {
      base = git(["merge-base", startingCommit, baseRef]);
    } catch {
      throw new BaseAllowanceError(
        `ratchet: cannot find a merge-base with ${baseRef}; fetch history (git fetch --unshallow origin) or set RATCHET_BASE_REF to a ref that exists`
      );
    }
  }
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

function allowancePath(root: string): string {
  return join(root, "scripts", "ratchet-allowance.json");
}
