import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gitChildEnv } from "./git-env.ts";

export async function captureCoordinatorIdentity() {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const git = (args: string[], options: ExecFileSyncOptions = {}) =>
    execFileSync("git", args, {
      cwd: repositoryRoot,
      env: gitChildEnv(),
      ...options,
    });
  const commit = (
    git(["rev-parse", "HEAD"], { encoding: "utf8" }) as string
  ).trim();
  const status = git([
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "-z",
  ]).toString("utf8");
  if (status.length === 0) return { commit, dirty: false, dirtyDigest: null };
  const statusLines = status.split("\0").filter(Boolean);
  const trackedChanges = statusLines
    .filter((line) => !line.startsWith("??"))
    .map((line) => line.slice(0, 2));
  const untrackedPaths = statusLines
    .filter((line) => line.startsWith("??"))
    .map((line) => line.slice(3));

  const digest = createHash("sha256");
  digest.update(status);
  digest.update(git(["diff", "--binary", "HEAD", "--"]));
  const untracked = git([
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]).toString("utf8");
  for (const path of untracked.split("\0").filter(Boolean)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Hash paths in order because each update mutates the same digest.
    await addPathToDigest(digest, repositoryRoot, path);
  }
  return {
    commit,
    dirty: true,
    dirtyDigest: digest.digest("hex"),
    trackedChanges,
    untrackedPaths,
  };
}

async function addPathToDigest(
  digest: Hash,
  repositoryRoot: string,
  path: string,
): Promise<void> {
  const entryPath = join(repositoryRoot, path);
  const info = await lstat(entryPath);
  digest.update(
    `\0${path}\0${info.isSymbolicLink() ? "symlink" : info.isDirectory() ? "directory" : "file"}\0`,
  );
  if (info.isSymbolicLink()) {
    digest.update(await readlink(entryPath));
    return;
  }
  if (info.isDirectory()) {
    for (const name of (await readdir(entryPath)).sort()) {
      if (name === ".git") continue;
      // oxlint-disable-next-line eslint/no-await-in-loop -- Hash sorted descendants in order to keep coordinator identity deterministic.
      await addPathToDigest(digest, repositoryRoot, join(path, name));
    }
    return;
  }
  digest.update(await readFile(entryPath));
}

export function taskContentIdentity(task: {
  input: { head?: unknown };
  title?: unknown;
  request?: unknown;
}) {
  return {
    head: task.input.head,
    title: task.title ?? null,
    request: task.request ?? null,
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sameIdentity(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}
