import { createHash } from "node:crypto";
import { extname } from "node:path";
import type { GitRun } from "./ratchet-base-allowance.ts";
import {
  runRatchet,
  type Allowance,
  type Failure,
  type Source,
} from "./ratchet.ts";

export const typescriptRule = "typescript-only";
export const allowanceFile = "scripts/ratchet-allowance.json";
const extensions = new Set([".js", ".mjs", ".cjs", ".jsx"]);
const prePilotRevision = "877d6ddcf073de9ad86a747b46217f0aedc1a91c";
// SHA-256 of the sorted JavaScript path array from the reviewed pilot. A squash
// merge can leave the reviewed Git object outside the default branch history.
const reviewedInventory =
  "83839a6b01bbc96fcfb5d2e3656a124c25c47d94bac4700c65f7d1ad51ebe8f8";

export function trackedJavaScript(git: GitRun, revision?: string): string[] {
  const args = revision
    ? ["ls-tree", "-rz", "--full-tree", revision]
    : ["ls-files", "--stage", "-z"];
  const placeholders = revision ? new Set<string>() : intentToAdd(git);
  return [
    ...new Set(
      git(...args)
        .split("\0")
        .flatMap((entry) => {
          const tab = entry.indexOf("\t");
          const path = entry.slice(tab + 1);
          return /^(100|120)/.test(entry) &&
            extensions.has(extname(path)) &&
            !placeholders.has(path)
            ? [path]
            : [];
        })
    ),
  ].sort();
}

function intentToAdd(git: GitRun): Set<string> {
  const args = ["diff", "--cached", "--no-renames", "--name-status", "-z"];
  const changes = (visibility: string) => {
    const fields = git(...args, visibility).split("\0");
    const statuses = new Map<string, string>();
    for (let index = 0; index + 1 < fields.length; index += 2) {
      statuses.set(fields[index + 1]!, fields[index]!);
    }
    return statuses;
  };
  const staged = changes("--ita-invisible-in-index");
  const visible = changes("--ita-visible-in-index");
  // A placeholder can also occupy a path removed from the index since HEAD.
  const paths = new Set([...visible.keys(), ...staged.keys()]);
  return new Set(
    [...paths].filter(
      (path) =>
        (visible.get(path) === "A" && !staged.has(path)) ||
        (staged.get(path) === "D" && visible.get(path) !== "D")
    )
  );
}

export function typescriptSource(paths: readonly string[]): Source {
  return () =>
    paths.map((file) => ({
      file,
      rule: typescriptRule,
      line: 1,
      column: 1,
      message: "Use TypeScript for new code paths.",
    }));
}

export function typescriptAllowance(allowance: Allowance): Allowance {
  return Object.fromEntries(
    Object.entries(allowance).flatMap(([file, rules]) =>
      rules[typescriptRule] !== undefined
        ? [[file, { [typescriptRule]: rules[typescriptRule] }]]
        : []
    )
  );
}

export function lintAllowance(allowance: Allowance): Allowance {
  return Object.fromEntries(
    Object.entries(allowance).flatMap(([file, rules]) => {
      const { [typescriptRule]: _typescript, ...lint } = rules;
      return Object.keys(lint).length > 0 ? [[file, lint]] : [];
    })
  );
}

export function checkTypeScript(
  paths: readonly string[],
  allowance: Allowance,
  baseAllowance: Allowance
): Failure[] {
  const { failures } = runRatchet({
    mode: "check",
    sources: [typescriptSource(paths)],
    allowance: typescriptAllowance(allowance),
    baseAllowance: typescriptAllowance(baseAllowance),
  });
  const live = new Set(paths);
  for (const file of Object.keys(typescriptAllowance(allowance))) {
    if (!live.has(file)) {
      failures.push({
        file,
        rule: typescriptRule,
        kind: "violation",
        line: 1,
        column: 1,
        message:
          "Remove the allowance entry for this path, which no longer contains tracked JavaScript.",
      });
    }
  }
  return failures;
}

export function committedSeed(
  git: GitRun,
  baseRef: string
): Allowance | undefined {
  let comparison: string;
  try {
    comparison = git(
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      baseRef + "^{commit}"
    ).trim();
  } catch {
    return undefined;
  }
  const history = seedHistory(git, "HEAD");
  const activation = history.pop();
  if (!activation) return undefined;
  const seed = reviewedSeed(
    git,
    allowanceAt(git, activation),
    comparison,
    activation
  );
  if (!seed) return undefined;
  // Keep reductions committed after activation while the comparison is pre-rollout.
  for (const revision of history) {
    const allowance = allowanceAt(git, revision);
    for (const path of Object.keys(seed)) {
      const count = allowance[path]?.[typescriptRule];
      if (count === undefined) delete seed[path];
    }
  }
  return seed;
}

function allowanceAt(git: GitRun, revision: string): Allowance {
  let contents: string;
  try {
    contents = git("show", revision + ":" + allowanceFile);
  } catch {
    return {};
  }
  return JSON.parse(contents) as Allowance;
}

function seedHistory(git: GitRun, revision: string): string[] {
  const revisions = git(
    "log",
    "--full-history",
    "--topo-order",
    "--format=%H",
    revision,
    "--",
    allowanceFile
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  const activation = revisions.findLastIndex(
    (commit) =>
      Object.keys(typescriptAllowance(allowanceAt(git, commit))).length > 0
  );
  return revisions.slice(0, activation + 1);
}

// Accept the reviewed inventory across a rebase or squash. Check both histories
// so an empty allowance after graduation cannot activate the seed again.
export function reviewedSeed(
  git: GitRun,
  allowance: Allowance,
  comparison: string,
  revision?: string
): Allowance | undefined {
  const entries = typescriptAllowance(allowance);
  const paths = Object.keys(entries).sort();
  const digest = createHash("sha256")
    .update(JSON.stringify(paths))
    .digest("hex");
  if (
    digest !== reviewedInventory ||
    paths.some((path) => entries[path]?.[typescriptRule] !== 1)
  )
    return undefined;
  const parents = revision
    ? git("rev-list", "--parents", "-1", revision).trim().split(" ").slice(1)
    : [git("rev-parse", "--verify", "HEAD").trim()];
  const [parent] = parents;
  if (!parent || parents.length !== 1) return undefined;
  let common: string;
  try {
    if (git("merge-base", parent, prePilotRevision).trim() !== prePilotRevision)
      return undefined;
    common = git("merge-base", comparison, parent).trim();
  } catch {
    return undefined;
  }
  const base = git(
    "rev-parse",
    "--verify",
    "--end-of-options",
    comparison + "^{commit}"
  ).trim();
  if (
    common !== base &&
    git("merge-base", common, prePilotRevision).trim() !== prePilotRevision
  )
    return undefined;
  return seedHistory(git, parent).length || seedHistory(git, base).length
    ? undefined
    : entries;
}

export function intersectTypeScriptAllowances(
  base: Allowance,
  head: Allowance
): Allowance {
  return Object.fromEntries(
    Object.entries(typescriptAllowance(base)).flatMap(([path, rules]) => {
      const count = head[path]?.[typescriptRule];
      return count === undefined
        ? []
        : [
            [
              path,
              { [typescriptRule]: Math.min(count, rules[typescriptRule]!) },
            ],
          ];
    })
  );
}

export function mergeAllowances(
  lint: Allowance,
  typescript: Allowance
): Allowance {
  return Object.fromEntries(
    [...new Set([...Object.keys(lint), ...Object.keys(typescript)])]
      .sort()
      .map((file) => [file, { ...lint[file], ...typescript[file] }])
  );
}

export function isJavaScriptPath(path: string): boolean {
  return extensions.has(extname(path));
}

// The TypeScript-only entries that survive a transfer. The rule does not apply
// to a TypeScript path, so the source's entry drops with the move.
export function transferredTypeScript(
  allowance: Allowance,
  from: string,
  to: string
): Allowance {
  const { [from]: _source, ...rest } = typescriptAllowance(allowance);
  return isJavaScriptPath(to) ? typescriptAllowance(allowance) : rest;
}
