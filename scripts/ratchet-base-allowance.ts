// Reads the allowance at the merge-base so checked-in allowance changes can
// only tighten the ratchet. Repositories without remotes use their starting
// commit, as factory run repositories are deliberately remote-free.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Allowance } from "./ratchet.ts";

export class BaseAllowanceError extends Error {}

export type GitRun = (...args: string[]) => string;

type BaseOptions = {
  git: GitRun;
  root: string;
  baseRef?: string;
  startingCommit?: string;
  comparison?: string;
  snapshot?: "index" | "committed";
};

export function readBaseAllowance(options: BaseOptions): Allowance {
  const git = options.git;
  const base = resolveBase(options);
  if (!base)
    return JSON.parse(
      readFileSync(allowancePath(options.root), "utf8")
    ) as Allowance;
  let serialized: string;
  try {
    serialized = git("show", `${base}:scripts/ratchet-allowance.json`);
  } catch {
    return {};
  }
  const parsed: unknown = JSON.parse(serialized);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("base ratchet allowance must be an object of files");
  }
  return parsed as Allowance;
}

// Reads a file's content at the comparison base, or undefined when the base has
// no such file. Resolves the base like `readBaseAllowance`, so it fails closed
// the same way when the merge-base cannot be found.
export function readBaseFile(
  options: BaseOptions
): (path: string) => string | undefined {
  const base = resolveBase(options);
  if (!base) return () => undefined;
  return (path) => gitFile(options.git, `${base}:${path}`);
}

// A tree-ish path such as `HEAD:a.ts` or `:a.ts` (the index), or undefined when
// the tree has no such file. Only absence is swallowed; a failed read throws.
export function gitFile(git: GitRun, spec: string): string | undefined {
  try {
    git("cat-file", "-e", spec);
  } catch {
    return undefined;
  }
  return git("show", spec);
}

export function readRenames(
  options: BaseOptions
): { from: string; to: string }[] {
  const git = options.git;
  let base: string | undefined;
  try {
    base = resolveBase(options);
  } catch (error) {
    if (error instanceof BaseAllowanceError) throw error;
    throw renameFailure();
  }
  if (!base) return [];
  try {
    const args = ["diff", "-M", "--diff-filter=R", "--name-status", "-z"];
    if (options.snapshot === "index") args.push("--cached");
    args.push(base);
    if (options.snapshot === "committed") args.push("HEAD");
    const fields = git(...args).split("\0");
    const renames = [];
    for (let index = 0; index + 2 < fields.length; index += 3) {
      renames.push({ from: fields[index + 1]!, to: fields[index + 2]! });
    }
    return renames;
  } catch {
    throw renameFailure();
  }
}

function renameFailure(): BaseAllowanceError {
  return new BaseAllowanceError(
    "ratchet: cannot detect renames from the merge-base; ensure the new file is staged and history is available"
  );
}

function resolveBase(options: BaseOptions): string | undefined {
  const { git } = options;
  if (options.comparison) {
    let comparison: string;
    try {
      comparison = git(
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${options.comparison}^{commit}`
      ).trim();
    } catch {
      throw new BaseAllowanceError(
        `ratchet: cannot resolve comparison revision ${options.comparison}; fetch the comparison history`
      );
    }
    if (
      options.snapshot === "committed" &&
      comparison === git("rev-parse", "HEAD").trim()
    ) {
      throw new BaseAllowanceError(
        "ratchet: the committed comparison revision must differ from HEAD"
      );
    }
    return comparison;
  }
  let starting = options.startingCommit;
  try {
    starting ??= git("rev-parse", "HEAD").trim();
  } catch {
    return undefined;
  }
  if (options.snapshot === "index") return starting;
  const baseRef = options.baseRef ?? "origin/main";
  try {
    git(
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      baseRef + "^{commit}"
    );
  } catch {
    if (!git("remote").trim()) return starting;
  }
  try {
    return git("merge-base", starting, baseRef).trim();
  } catch {
    throw new BaseAllowanceError(
      `ratchet: cannot find a merge-base with ${baseRef}; fetch history (git fetch --unshallow origin) or set RATCHET_BASE_REF to a ref that exists`
    );
  }
}

function allowancePath(root: string): string {
  return join(root, "scripts", "ratchet-allowance.json");
}
