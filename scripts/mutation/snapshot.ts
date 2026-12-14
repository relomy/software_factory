import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gitChildEnv } from "../../coordinator/git-env.ts";

export interface SnapshotEntry {
  mode: string;
  oid: string;
  path: string;
}

interface SelectionOptions {
  mode?: string;
  base?: string;
  head?: string;
  comparison?: string;
  paths?: string[];
  cwd?: string;
}

export function git(root: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd: root,
    env: gitChildEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function parseEntries(text: string, fromTree: boolean) {
  return text
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf("\t");
      const [mode, second, third] = entry.slice(0, tab).split(" ") as [
        string,
        string,
        string,
      ];
      if (!fromTree && third !== "0")
        throw new Error("Resolve index conflicts before mutation testing");
      return {
        mode,
        oid: fromTree ? third : second,
        path: entry.slice(tab + 1),
      };
    });
}

function entries(root: string, revision?: string) {
  return parseEntries(
    git(
      root,
      ...(revision
        ? ["ls-tree", "-rz", "--full-tree", revision]
        : ["ls-files", "--stage", "-z"]),
    ).toString(),
    Boolean(revision),
  );
}

// Test machinery that only runs inside test runs; named explicitly, not globbed.
const mutationRunnerFiles = new Set([
  "scripts/mutation-node-runner.ts",
  "scripts/mutation-node-preload.ts",
  "scripts/mutation-node-reporter.ts",
]);

export function eligible(path: string) {
  return (
    !mutationRunnerFiles.has(path) &&
    /^(coordinator|scripts)\/[\s\S]+\.(mjs|ts)$/.test(path) &&
    !/\.(test|spec)\.(mjs|ts)$|\.d\.ts$/.test(path) &&
    !/(^|\/)(fixtures?|test-support|tests?|__tests__|diagnostics|generated|node_modules|dist|build|coverage|reports)(\/|$)/.test(
      path,
    )
  );
}

export function assertIndexUnchanged(
  before: SnapshotEntry[],
  after: SnapshotEntry[],
) {
  if (JSON.stringify(before) !== JSON.stringify(after))
    throw new Error("Index changed during selection; retry mutation testing");
}

function snapshotDigest(snapshotEntries: SnapshotEntry[]) {
  return createHash("sha256")
    .update(JSON.stringify(snapshotEntries))
    .digest("hex");
}

const globCharacters = /[*?[\]{}]/;

// Explicit paths are validated, never filtered: every rejected path is named.
function explicitFiles(
  root: string,
  cwd: string,
  paths: string[] | undefined,
  snapshotEntries: SnapshotEntry[],
) {
  if (!paths?.length)
    throw new Error("paths mode requires at least one path argument");
  const realRoot = realpathSync(root);
  const realCwd = realpathSync(cwd);
  const byPath = new Map(snapshotEntries.map((entry) => [entry.path, entry]));
  const problems: string[] = [];
  const files = new Set<string>();
  for (const given of paths) {
    const absolute = resolve(realCwd, given);
    // Resolve symlinks in the directories only: a tracked symlink must stay visible.
    const ancestor = existingAncestor(dirname(absolute));
    const normalized = relative(
      realRoot,
      join(realpathSync(ancestor), relative(ancestor, absolute)),
    );
    const reject = (reason: string) => problems.push(`${reason}: ${given}`);
    if (globCharacters.test(given))
      reject("glob patterns are not supported, name each file");
    else if (
      !normalized ||
      normalized.startsWith("../") ||
      normalized === ".." ||
      isAbsolute(normalized)
    )
      reject("outside the repository");
    else if (!eligible(normalized)) reject("ineligible, not a mutation target");
    else if (!byPath.has(normalized)) reject("missing at HEAD");
    else if (!["100644", "100755"].includes(byPath.get(normalized)!.mode))
      reject("not a regular file at HEAD");
    else files.add(normalized);
  }
  if (problems.length)
    throw new Error(`Cannot mutate the given paths:\n${problems.join("\n")}`);
  return [...files].sort();
}

export function selectSnapshot(
  root: string,
  { mode, base, head, comparison, paths, cwd = root }: SelectionOptions,
) {
  if (mode !== "paths" && paths?.length)
    throw new Error("Only paths mode accepts path arguments");
  if (mode === "paths" && base)
    throw new Error("paths mode does not accept --base");
  if (mode === "paths" && comparison)
    throw new Error("paths mode does not accept --comparison");
  if (
    mode === "diff" &&
    git(root, "rev-parse", "--is-shallow-repository").toString().trim() ===
      "true"
  )
    throw new Error(
      "Diff mutation testing requires full history; fetch with --unshallow first",
    );
  if (!["staged", "diff", "paths"].includes(mode as string))
    throw new Error("Choose staged, diff or paths mode explicitly");
  const assessedCommit = git(
    root,
    "rev-parse",
    "--verify",
    `${head ?? "HEAD"}^{commit}`,
  )
    .toString()
    .trim();
  let comparisonBase = mode === "paths" ? null : assessedCommit;
  comparison ??= "merge-base";
  if (mode === "diff") {
    if (!base || !head)
      throw new Error("diff requires explicit --base and --head commits");
    if (!["merge-base", "direct"].includes(comparison))
      throw new Error("Unknown comparison mode");
    const resolvedBase = git(root, "rev-parse", "--verify", `${base}^{commit}`)
      .toString()
      .trim();
    comparisonBase =
      comparison === "merge-base"
        ? git(root, "merge-base", resolvedBase, assessedCommit)
            .toString()
            .trim()
        : resolvedBase;
  }
  const snapshotEntries = entries(
    root,
    mode === "staged" ? undefined : assessedCommit,
  );
  if (mode === "paths") {
    const files = explicitFiles(root, cwd, paths, snapshotEntries);
    return {
      mode,
      assessedCommit,
      comparisonBase,
      comparison: "none",
      snapshotDigest: snapshotDigest(snapshotEntries),
      paths: files,
      files,
      entries: snapshotEntries,
    };
  }
  const changed = git(
    root,
    "diff",
    "--no-ext-diff",
    "--no-renames",
    "--name-only",
    "--diff-filter=AM",
    "-z",
    ...(mode === "staged"
      ? ["--cached", assessedCommit]
      : [comparisonBase as string, assessedCommit]),
    "--",
  )
    .toString()
    .split("\0")
    .filter(Boolean);
  if (mode === "staged") assertIndexUnchanged(snapshotEntries, entries(root));
  const files = changed.filter(eligible).sort();
  return {
    mode,
    assessedCommit,
    comparisonBase,
    comparison: mode === "staged" ? "index" : comparison,
    snapshotDigest: snapshotDigest(snapshotEntries),
    files,
    entries: snapshotEntries,
  };
}

export async function exportSnapshot(
  root: string,
  selection: { entries: SnapshotEntry[] },
  destination: string,
) {
  mkdirSync(destination, { recursive: true });
  for (const entry of selection.entries) {
    const path = resolve(destination, entry.path);
    const local = relative(destination, path);
    if (
      local.startsWith("../") ||
      isAbsolute(local) ||
      entry.path.includes("\\") ||
      !["100644", "100755"].includes(entry.mode)
    ) {
      throw new Error(
        `Unsupported snapshot entry: ${JSON.stringify(entry.path)} (${entry.mode})`,
      );
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, git(root, "cat-file", "blob", entry.oid), {
      mode: entry.mode === "100755" ? 0o755 : 0o644,
    });
  }
  git(destination, "init", "-q", "--template=");
  git(destination, "add", "--force", "--all");
  git(
    destination,
    "-c",
    "user.name=Mutation snapshot",
    "-c",
    "user.email=mutation@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "test: snapshot mutation inputs",
  );
}

export function existingAncestor(path: string): string {
  if (existsSync(path)) return path;
  const parent = dirname(path);
  return parent === path ? path : existingAncestor(parent);
}
