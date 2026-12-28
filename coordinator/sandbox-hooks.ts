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
// It refuses (outcome "unavailable") to follow a symlink on either side: one in the destination path inside the
// worktree, which could send the copy outside it, or one in the source hooks directory, which would be copied as a
// link to a host path the sandbox cannot read. A copy that fails midway leaves no partial directory behind.
// The outcome is always returned so the run can record it; "unavailable" means the sandbox's commits ran without
// the repository's hooks.
import { cp, lstat, readFile, readdir, realpath, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { resolveHooksDirectory } from "./hook-gate.ts";
import { errorMessageText } from "./error-output.ts";
import { isMissing } from "./missing-file.ts";
import type { RunRepositoryGit } from "./run-repository.ts";

// -> { outcome: "copied", directory, files }
//  | { outcome: "present", directory, location: "worktree" | "git-directory" }
//  | { outcome: "none" }
//  | { outcome: "unavailable", directory?, reason, generated?: false }
//    (`generated: false`: the configured hooks directory was never generated in the source checkout)
// (`describeSandboxHooks` also takes { outcome: "not-run" }, which the run summary reports when the sandbox never
// opened and so nothing was provisioned.)
// `git` returns the trimmed stdout and throws on a non-zero exit.
interface HooksFacts {
  sourcePath: string;
  worktreePath: string;
  git: RunRepositoryGit;
}
// The outcomes above share `outcome`; each carries only the fields listed for it.
export type HooksResult = {
  outcome: string;
  directory?: string;
  files?: number;
  location?: string;
  reason?: string;
  generated?: false;
};

export async function provisionSandboxHooks({
  sourcePath,
  worktreePath,
  git,
}: HooksFacts): Promise<HooksResult> {
  try {
    return await copyHooksIfNeeded({ sourcePath, worktreePath, git });
  } catch (error) {
    return {
      outcome: "unavailable",
      reason: `the hooks could not be checked (${errorMessageText(error)})`,
    };
  }
}

async function copyHooksIfNeeded({
  sourcePath,
  worktreePath,
  git,
}: HooksFacts): Promise<HooksResult> {
  const topLevel = await realpath(
    git(sourcePath, "rev-parse", "--show-toplevel"),
  );
  const { configured, directory, trackedPath } = resolveHooksDirectory(
    sourcePath,
    git,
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
    return {
      ...unavailable(
        trackedPath,
        "it does not exist in the source checkout (the hooks manager never generated it there, for example husky never ran on the host)",
      ),
      generated: false,
    };
  if (files.length === 0) return unavailable(trackedPath, "it is empty");
  const link = await firstSymlink(directory);
  if (link)
    return unavailable(
      trackedPath,
      `${link === "." ? "it is" : `${link} is`} a symlink, which is not copied (a copied link would point at the source checkout)`,
    );
  const paths = files.map((file) => relative(topLevel, file));
  if (!allIgnored(git, topLevel, paths))
    return unavailable(
      trackedPath,
      "it is not git-ignored, so copying it would dirty the worktree",
    );
  // Only baked absolute paths of the source checkout are refused. `~` and `$HOME` are legitimate (husky's
  // generated `.husky/_/h` has them): they expand when the hook runs inside the sandbox, not on the host.
  for (const file of files)
    if (await namesPath(file, [topLevel, sourcePath]))
      return unavailable(
        trackedPath,
        `${relative(directory, file)} names the absolute path of the source checkout, which the sandbox cannot read`,
      );
  const destination = join(worktreePath, trackedPath);
  const blocked = await destinationProblem(worktreePath, destination);
  if (blocked) return unavailable(trackedPath, blocked);
  try {
    await cp(directory, destination, {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  } catch (error) {
    // The destination was absent when this started, so whatever is there now is this copy's remains.
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
  return { outcome: "copied", directory: trackedPath, files: files.length };
}

const unavailable = (directory: string, reason: string) => ({
  outcome: "unavailable",
  directory,
  reason,
});

// Why `destination` must not be written, or null. Every existing component below the worktree must be a real
// directory (a link could lead out of the worktree, and `cp` would write through it), and the deepest existing
// ancestor must resolve inside the worktree.
async function destinationProblem(worktreePath: string, destination: string) {
  const parts = relative(worktreePath, destination).split(sep);
  let current = worktreePath;
  let deepestExisting = worktreePath;
  for (const part of parts) {
    current = join(current, part);
    let entry: Awaited<ReturnType<typeof lstat>>;
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Resolve each parent before checking the next directory.
      entry = await lstat(current);
    } catch (error) {
      if (isMissing(error)) break;
      throw error;
    }
    if (entry.isSymbolicLink())
      return `${relative(worktreePath, current)} in the sandbox worktree is a symlink, so the copy could land outside it`;
    deepestExisting = current;
  }
  const root = await realpath(worktreePath);
  const real = await realpath(deepestExisting);
  if (real !== root && !real.startsWith(`${root}${sep}`))
    return `${relative(worktreePath, dirname(destination))} in the sandbox worktree resolves outside it`;
  return null;
}

// The first symlink in or at `directory` (paths relative to it, "." for the directory itself), not following any.
async function firstSymlink(directory: string) {
  if ((await lstat(directory)).isSymbolicLink()) return ".";
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  const link = entries.find((entry) => entry.isSymbolicLink());
  return link ? relative(directory, join(link.parentPath, link.name)) : null;
}

export async function copyNativeHooks(directory: string, destination: string) {
  if (await firstSymlink(directory))
    throw new Error("Publication native hooks contain a symlink");
  await cp(directory, destination, {
    recursive: true,
    errorOnExist: true,
    force: false,
    async filter(path: string) {
      const entry = await lstat(path);
      if (!entry.isDirectory() && !entry.isFile())
        throw new Error(
          "Publication native hooks contain an unsupported entry",
        );
      return true;
    },
  });
}

// Native hooks live in the repository's git directory, which the task worktree shares and the sandbox reads.
async function nativeHooks(
  topLevel: string,
  directory: string,
): Promise<HooksResult> {
  const hooks = (await listFiles(directory)).filter(
    (file) => !file.endsWith(".sample"),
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
async function listFiles(directory: string) {
  try {
    const entries = await readdir(directory, {
      recursive: true,
      withFileTypes: true,
    });
    return entries
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name));
  } catch (error) {
    if (isMissing(error, { notADirectory: true })) return [];
    throw error;
  }
}

// `git check-ignore -q` fails for a path git does not ignore; a tracked path is never ignored.
function allIgnored(git: RunRepositoryGit, topLevel: string, paths: string[]) {
  return paths.every((path) => {
    try {
      git(topLevel, "check-ignore", "-q", "--", path);
      return true;
    } catch {
      return false;
    }
  });
}

async function namesPath(file: string, candidates: string[]) {
  const contents = await readFile(file, "utf8").catch(() => "");
  return candidates.some((candidate) => contents.includes(candidate));
}

const LINES: Record<string, (result: HooksResult) => string> = {
  copied: ({ directory, files }) =>
    `Git hooks: copied the generated ${directory} (${files} file${files === 1 ? "" : "s"}) from the source checkout into the sandbox worktree, so commits there run the repository's hooks`,
  present: ({ directory, location }) =>
    location === "git-directory"
      ? `Git hooks: native hooks in ${directory} are in the shared git directory, so commits in the sandbox run them`
      : `Git hooks: ${directory} was already in the sandbox worktree, so commits there run the repository's hooks`,
  none: () => "Git hooks: no hooks configured in the source checkout",
  "not-run": () =>
    "Git hooks: not checked, the model sandbox never opened in this run",
  unavailable: ({ directory, reason }) =>
    `Git hooks UNAVAILABLE in the sandbox: ${directory ? `${directory} is configured but ${reason}` : reason}, so model commits there ran without the repository's hooks (the hook gate still re-runs them on the host)`,
};

// One line for the run report and summary.
export function describeSandboxHooks(result: HooksResult) {
  return LINES[result.outcome]!(result);
}
