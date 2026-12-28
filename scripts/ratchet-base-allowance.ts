// Selects the ratchet comparison and reads evidence from its two snapshots.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { allowanceFile, readAllowance } from "./ratchet-allowance-file.ts";
import { countRules } from "./ratchet-count-rules.ts";
import { configFile, introducedRules } from "./ratchet-new-entries.ts";
import { trackedJavaScript } from "./ratchet-typescript.ts";
import type { Allowance } from "./ratchet.ts";

export class BaseAllowanceError extends Error {}

export type GitRun = (...args: string[]) => string;

export type BaseOptions = {
  git: GitRun;
  root: string;
  baseRef?: string;
  baseVariable?: string;
  startingCommit?: string;
  comparison?: string;
  snapshot?: "index" | "committed";
};

type ComparisonRequest =
  | { mode: "--check" | "--staged" }
  | { mode: "--committed"; revision: string };

// The base the environment names: RATCHET_BASE_REF, then FACTORY_DIFF_BASE (the
// commit a factory run repository, which has no remote, is compared with). An
// empty value counts as unset. With neither, the default stays `origin/main`.
export function namedBase(env: NodeJS.ProcessEnv = process.env): {
  baseRef?: string;
  baseVariable?: string;
} {
  for (const baseVariable of ["RATCHET_BASE_REF", "FACTORY_DIFF_BASE"]) {
    const baseRef = env[baseVariable];
    if (baseRef) return { baseRef, baseVariable };
  }
  return {};
}

export function readComparison(
  {
    git,
    root,
    baseRef = "origin/main",
    baseVariable,
  }: Pick<BaseOptions, "git" | "root" | "baseRef" | "baseVariable">,
  request: ComparisonRequest,
) {
  const { mode } = request;
  const committed = mode === "--committed";
  const comparison = committed
    ? request.revision
    : mode === "--staged"
      ? "HEAD"
      : undefined;
  const snapshot = committed
    ? "committed"
    : mode === "--staged"
      ? "index"
      : undefined;
  const options: BaseOptions = {
    git,
    root,
    baseRef,
    baseVariable,
    comparison,
    snapshot,
  };
  const base = resolveBase(options);
  const baseAllowance = allowanceAt(options, base);
  const renames = renamesSince(options, base);
  const changed = changedSince(options, base);
  const candidateRevision = committed ? "HEAD" : undefined;
  const prefix = snapshot ? `${candidateRevision ?? ""}:` : undefined;
  const baseFile = (file: string) =>
    base ? gitFile(git, `${base}:${file}`) : undefined;
  const headFile = (file: string) =>
    prefix === undefined
      ? worktreeFile(root, file)
      : gitFile(git, prefix + file);
  return {
    baseAllowance,
    renames,
    counts: { rules: countRules, base: baseFile, head: headFile, changed },
    allowance: () =>
      readAllowance(
        join(root, allowanceFile),
        prefix === undefined ? undefined : git("show", prefix + allowanceFile),
      ),
    introduced: () =>
      introducedRules(baseFile(configFile), headFile(configFile)),
    trackedJavaScript: () => trackedJavaScript(git, candidateRevision),
    // The default TypeScript check also limits the allowance against HEAD.
    readHeadAllowance: () =>
      readBaseAllowance({ root, git, snapshot: "index" }),
  };
}

function readBaseAllowance(options: BaseOptions): Allowance {
  return allowanceAt(options, resolveBase(options));
}

function allowanceAt(
  options: BaseOptions,
  base: string | undefined,
): Allowance {
  const git = options.git;
  if (!base)
    return JSON.parse(
      readFileSync(join(options.root, allowanceFile), "utf8"),
    ) as Allowance;
  let serialized: string;
  try {
    serialized = git("show", `${base}:${allowanceFile}`);
  } catch {
    return {};
  }
  const parsed: unknown = JSON.parse(serialized);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("base ratchet allowance must be an object of files");
  }
  return parsed as Allowance;
}

function worktreeFile(root: string, file: string): string | undefined {
  try {
    return readFileSync(join(root, file), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

// A tree-ish path such as `HEAD:a.ts` or `:a.ts` (the index). Returns undefined
// when the tree has no such file, which `cat-file -e` reports by failing; any
// other failure surfaces from `show`.
function gitFile(git: GitRun, spec: string): string | undefined {
  try {
    git("cat-file", "-e", spec);
  } catch {
    return undefined;
  }
  return git("show", spec);
}

// The files that differ from the comparison base in the tree being checked: the
// worktree (plus untracked files that are not ignored), the index for `--staged`
// or HEAD for `--committed`. Renamed-to paths are included. Undefined when there
// is no base, so every listed file is compared. Fails closed when Git cannot list
// the changes.
function changedSince(options: BaseOptions, base: string | undefined) {
  if (!base) return undefined;
  try {
    const names = snapshotDiff(options, base, "--name-only");
    if (!options.snapshot) {
      const untracked = ["ls-files", "--others", "--exclude-standard", "-z"];
      names.push(...options.git(...untracked).split("\0"));
    }
    return new Set(names.filter(Boolean));
  } catch {
    throw new BaseAllowanceError(
      "ratchet: cannot list the files changed since the merge-base; ensure history is available",
    );
  }
}

export function readRenames(
  options: BaseOptions,
): { from: string; to: string }[] {
  let base: string | undefined;
  try {
    base = resolveBase(options);
  } catch (error) {
    if (error instanceof BaseAllowanceError) throw error;
    throw renameFailure();
  }
  return renamesSince(options, base);
}

function renamesSince(options: BaseOptions, base: string | undefined) {
  if (!base) return [];
  try {
    const fields = snapshotDiff(
      options,
      base,
      "--diff-filter=R",
      "--name-status",
    );
    const renames = [];
    for (let index = 0; index + 2 < fields.length; index += 3) {
      renames.push({ from: fields[index + 1]!, to: fields[index + 2]! });
    }
    return renames;
  } catch {
    throw renameFailure();
  }
}

function snapshotDiff(options: BaseOptions, base: string, ...flags: string[]) {
  const args = ["diff", "-M", ...flags, "-z"];
  if (options.snapshot === "index") args.push("--cached");
  args.push(base);
  if (options.snapshot === "committed") args.push("HEAD");
  return options.git(...args).split("\0");
}

function renameFailure(): BaseAllowanceError {
  return new BaseAllowanceError(
    "ratchet: cannot detect renames from the merge-base; ensure the new file is staged and history is available",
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
        `${options.comparison}^{commit}`,
      ).trim();
    } catch {
      throw new BaseAllowanceError(
        `ratchet: cannot resolve comparison revision ${options.comparison}; fetch the comparison history`,
      );
    }
    if (
      options.snapshot === "committed" &&
      comparison === git("rev-parse", "HEAD").trim()
    ) {
      throw new BaseAllowanceError(
        "ratchet: the committed comparison revision must differ from HEAD",
      );
    }
    return mergeBaseWithHead(git, options.comparison, comparison);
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
      baseRef + "^{commit}",
    );
  } catch {
    if (options.baseVariable) {
      throw new BaseAllowanceError(
        `ratchet: ${options.baseVariable}=${baseRef} does not resolve to a commit; set it to a ref or commit that exists`,
      );
    }
    if (!git("remote").trim()) return starting;
  }
  try {
    return git("merge-base", starting, baseRef).trim();
  } catch {
    throw new BaseAllowanceError(
      `ratchet: cannot find a merge-base with ${options.baseVariable ? `${options.baseVariable}=` : ""}${baseRef}; fetch history (git fetch --unshallow origin) or set RATCHET_BASE_REF to a ref that exists`,
    );
  }
}

// A pull request is compared with the point where it branched, not with the tip
// of the branch it targets, so what that branch changed since is not charged to
// it. On a push to the default branch the comparison is already an ancestor of
// HEAD, and the merge-base is the comparison itself. Fails closed like the
// default comparison when the merge-base cannot be found.
function mergeBaseWithHead(
  git: GitRun,
  revision: string,
  comparison: string,
): string {
  try {
    return git("merge-base", comparison, "HEAD").trim();
  } catch {
    throw new BaseAllowanceError(
      `ratchet: cannot find a merge-base of ${revision} and HEAD; fetch the comparison history (git fetch --unshallow origin)`,
    );
  }
}
