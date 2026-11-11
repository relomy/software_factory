// Git hooks for model commits in the sandbox.
//
// A model commit in the Seatbelt sandbox runs the repository's hooks only if git can find them from the task
// worktree. husky's generated, gitignored hooks directory (`.husky/_`) is created by `husky`, which first writes
// `core.hooksPath` to the shared config; the sandbox denies that write, so husky stops before generating the
// directory, while the config the operator's host run left behind still points at it. Git then finds nothing and
// skips every hook without a word.
//
// Before setup runs, the coordinator copies the source checkout's generated hooks directory into the task worktree
// from the host. It never writes git config, never overwrites a directory the worktree already has, and copies only
// what git ignores (a tracked or unignored copy would dirty the worktree, which setup's check refuses).
// The outcome is always returned so the run can record it; "unavailable" means the sandbox's commits ran without
// the repository's hooks.
import { cp, readFile, readdir, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { resolveHooksDirectory } from "./hook-gate.mjs";

// -> { outcome: "copied", directory, files }
//  | { outcome: "present", directory, location: "worktree" | "git-directory" }
//  | { outcome: "none" }
//  | { outcome: "unavailable", directory?, reason }
// `git` is `(cwd, ...args) => trimmed stdout`, throwing on a non-zero exit.
export async function provisionSandboxHooks({ sourcePath, worktreePath, git }) {
  try {
    return await provision({ sourcePath, worktreePath, git });
  } catch (error) {
    return {
      outcome: "unavailable",
      reason: `the hooks could not be checked (${error instanceof Error ? error.message : String(error)})`,
    };
  }
}

async function provision({ sourcePath, worktreePath, git }) {
  const topLevel = await realpath(
    git(sourcePath, "rev-parse", "--show-toplevel")
  );
  const { configured, directory, trackedPath } = resolveHooksDirectory(
    sourcePath,
    git
  );
  if (!configured) return await nativeHooks(topLevel, directory);
  if (!trackedPath) {
    // Outside the source checkout the sandbox cannot be assumed to read it, and nothing here copies it.
    return (await listFiles(directory)).length === 0
      ? { outcome: "none" }
      : {
          outcome: "unavailable",
          directory,
          reason: "it is outside the source checkout, so it is not copied",
        };
  }
  // Already in the worktree: a tracked directory, or one something else put there. Never overwritten.
  if (existsSync(join(worktreePath, trackedPath)))
    return { outcome: "present", directory: trackedPath, location: "worktree" };
  const files = await listFiles(directory);
  if (!existsSync(directory))
    return unavailable(
      trackedPath,
      "it does not exist in the source checkout (the hooks manager never generated it there, for example husky never ran on the host)"
    );
  if (files.length === 0) return unavailable(trackedPath, "it is empty");
  const paths = files.map((file) => relative(topLevel, file));
  if (!allIgnored(git, topLevel, paths))
    return unavailable(
      trackedPath,
      "it is not git-ignored, so copying it would dirty the worktree"
    );
  for (const file of files)
    if (await namesPath(file, [topLevel, sourcePath]))
      return unavailable(
        trackedPath,
        `${relative(directory, file)} names the absolute path of the source checkout, which the sandbox cannot read`
      );
  await cp(directory, join(worktreePath, trackedPath), {
    recursive: true,
    errorOnExist: true,
    force: false,
  });
  return { outcome: "copied", directory: trackedPath, files: files.length };
}

const unavailable = (directory, reason) => ({
  outcome: "unavailable",
  directory,
  reason,
});

// Native hooks live in the repository's git directory, which the task worktree shares and the sandbox reads.
async function nativeHooks(topLevel, directory) {
  const hooks = (await listFiles(directory)).filter(
    (file) => !file.endsWith(".sample")
  );
  if (hooks.length === 0) return { outcome: "none" };
  const inTree = relative(topLevel, directory);
  return {
    outcome: "present",
    directory: inTree.startsWith("..") ? directory : inTree,
    location: "git-directory",
  };
}

// Every file under `directory` (absolute paths); none when it does not exist.
async function listFiles(directory) {
  try {
    const entries = await readdir(directory, {
      recursive: true,
      withFileTypes: true,
    });
    return entries
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name));
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
    throw error;
  }
}

// `git check-ignore -q` fails for a path git does not ignore; a tracked path is never ignored.
function allIgnored(git, topLevel, paths) {
  return paths.every((path) => {
    try {
      git(topLevel, "check-ignore", "-q", "--", path);
      return true;
    } catch {
      return false;
    }
  });
}

async function namesPath(file, candidates) {
  const contents = await readFile(file, "utf8").catch(() => "");
  return candidates.some((candidate) => contents.includes(candidate));
}

const LINES = {
  copied: ({ directory, files }) =>
    `Git hooks: copied the generated ${directory} (${files} file${files === 1 ? "" : "s"}) from the source checkout into the sandbox worktree, so commits there run the repository's hooks`,
  present: ({ directory, location }) =>
    location === "git-directory"
      ? `Git hooks: native hooks in ${directory} are in the shared git directory, so commits in the sandbox run them`
      : `Git hooks: ${directory} was already in the sandbox worktree, so commits there run the repository's hooks`,
  none: () => "Git hooks: no hooks configured in the source checkout",
  unavailable: ({ directory, reason }) =>
    `Git hooks UNAVAILABLE in the sandbox: ${directory ? `${directory} is configured but ${reason}` : reason}, so model commits there ran without the repository's hooks (the hook gate still re-runs them on the host)`,
};

// One line for the run report and summary.
export function describeSandboxHooks(result) {
  return LINES[result.outcome](result);
}
