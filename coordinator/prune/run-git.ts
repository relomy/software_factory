// What `prune` asks git about a run repository: its worktrees, whether they are clean, and which dependency directories
// in them git ignores with nothing tracked beneath, no repository inside, every directory inside them listable, and a
// parent the owner can change. Private to `prune.ts`; it reads git and the disk and removes nothing. Every git call of
// prune goes through here: nothing the repository configures is run, and a call has a time limit.
import { execFileSync } from "node:child_process";
import { access, constants, lstat, readdir, realpath } from "node:fs/promises";
import { lstatSync } from "node:fs";
import type { Dirent } from "node:fs";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { gitChildEnv } from "../git-env.ts";
import { isMissing } from "../missing-file.ts";
import { contains } from "../prune-storage.ts";

/** The directory names prune treats as removable dependency or cache directories. */
export const DEPENDENCY_NAMES = new Set([
  "node_modules",
  ".venv",
  "__pycache__",
  "dist",
  ".pytest_cache",
  ".ruff_cache",
]);

// A condition git or the saved record shows: the run is not clean or its refs do not match. Anything else thrown while
// selecting a run (a filesystem error, a bug) is not that, and is reported as an error rather than as a dirty run.
export class NotCleanError extends Error {}

/** How long one git call may take before it is killed and fails, keeping what it was asked about. */
const DEFAULT_GIT_TIMEOUT_MS = 5 * 60_000;
let timeLimit = DEFAULT_GIT_TIMEOUT_MS;

const GIT_ON_PATH = "git";
let gitCommand = GIT_ON_PATH;

// Apple's launcher, which costs more than most calls do; elsewhere `git` is the binary itself.
const APPLE_GIT = process.platform === "darwin" ? "/usr/bin/git" : undefined;

// How long each of the two lookup calls may take, or one git call when that is shorter.
const LOOKUP_TIMEOUT_MS = 10_000;

// Whether `git` on `PATH` is the launcher. Any other git found first may be a wrapper that adds settings, so it is not
// passed by. A relative entry depends on the folder a call runs in.
function launcherIsFirst(launcher: string) {
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(entry)) return false;
    // Not `join`, which drops a `..` that the system resolves after following a link before it.
    const path = `${entry}/git`;
    if (path === launcher) return true;
    if (lstatSync(path, { throwIfNoEntry: false })) return false;
  }
  return false;
}

// The folder a git says it is in. An inherited `GIT_EXEC_PATH` would be the answer whatever git runs, so it is left out.
const execPath = (command: string) =>
  execFileSync(command, ["--exec-path"], {
    env: { ...gitChildEnv(), GIT_EXEC_PATH: undefined },
    encoding: "utf8",
    timeout: Math.min(timeLimit, LOOKUP_TIMEOUT_MS),
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
  }).replace(/\n$/u, "");

// The binary behind the launcher, once it has run and named the same folder; otherwise the `git` on `PATH`.
function findGit(launcher: string | undefined) {
  try {
    if (launcher === undefined || !launcherIsFirst(launcher))
      return GIT_ON_PATH;
    const folder = execPath(launcher);
    const binary = join(folder, "git");
    return isAbsolute(folder) && execPath(binary) === folder
      ? binary
      : GIT_ON_PATH;
  } catch {
    // A git that does not work at all fails in the first real call.
    return GIT_ON_PATH;
  }
}

/**
 * Runs `work` with its git calls limited to `timeoutMs` and, where the `git` on `PATH` is Apple's launcher, started from
 * the binary behind it. Calls outside it, such as those of the end-of-run cleanup, start the `git` on `PATH`: their
 * process can outlive the binary's folder.
 */
export async function withDirectGit<T>(
  {
    timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
    appleGit = APPLE_GIT,
  }: { timeoutMs?: number; appleGit?: string },
  work: () => Promise<T>,
) {
  timeLimit = timeoutMs;
  gitCommand = findGit(appleGit);
  try {
    return await work();
  } finally {
    timeLimit = DEFAULT_GIT_TIMEOUT_MS;
    gitCommand = GIT_ON_PATH;
  }
}

// Room for the listing of every file of a checkout; a listing that still does not fit fails like any other git failure.
const OUTPUT_LIMIT = 1024 * 1024 * 1024;

/**
 * Git's stdout as bytes, without optional locks, the fsmonitor or a lazy fetch from a remote, so reading a run
 * repository changes nothing in it and runs nothing it names. A non-zero exit or the time limit throws.
 */
export function readGit(
  cwd: string,
  args: string[],
  { input, env }: { input?: string; env?: Record<string, string> } = {},
) {
  const command = gitCommand;
  try {
    return execFileSync(
      command,
      ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
      {
        cwd,
        env: { ...gitChildEnv(), GIT_NO_LAZY_FETCH: "1", ...env },
        ...(input === undefined ? {} : { input }),
        maxBuffer: OUTPUT_LIMIT,
        timeout: timeLimit,
        killSignal: "SIGKILL",
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
  } catch (error) {
    // Node's message starts with the command it ran; the report says `git` whichever one that was.
    if (error instanceof Error)
      error.message = error.message.replace(command, GIT_ON_PATH);
    throw error;
  }
}

// Git's own exit code is data here (`check-ignore` exits 1 for "not ignored"); a failure to run git at all, or a call
// past the time limit, throws. The output is not trimmed: a `-z` listing may start or end with a name's own blanks.
export async function git(
  cwd: string,
  ...args: string[]
): Promise<{ code: number; stdout: string }> {
  return gitWith(cwd, args);
}

function gitWith(cwd: string, args: string[], env?: Record<string, string>) {
  try {
    const stdout = readGit(cwd, args, { env }).toString("utf8");
    return { code: 0, stdout };
  } catch (error) {
    if (
      error instanceof Error &&
      "status" in error &&
      typeof error.status === "number"
    )
      return {
        code: error.status,
        stdout:
          "stdout" in error && Buffer.isBuffer(error.stdout)
            ? error.stdout.toString("utf8")
            : "",
      };
    throw error;
  }
}

// The filter names `directory` and every submodule below it configure: `git status` reads a submodule with its own.
async function filterNames(
  directory: string,
  names: Set<string>,
): Promise<number> {
  const configured = await git(
    directory,
    "config",
    "-z",
    "--name-only",
    "--get-regexp",
    "^filter\\.",
  );
  // Exit code 1 is "no such key": no filter is configured.
  if (configured.code > 1) return configured.code;
  for (const key of configured.stdout.split("\0")) {
    const name = /^filter\.(.*)\.[^.]+$/su.exec(key)?.[1];
    if (name !== undefined) names.add(name);
  }
  const staged = await git(directory, "ls-files", "-s", "-z");
  if (staged.code !== 0) return staged.code;
  for (const entry of staged.stdout.split("\0")) {
    if (!entry.startsWith("160000 ")) continue;
    const submodule = join(directory, entry.slice(entry.indexOf("\t") + 1));
    // oxlint-disable-next-line eslint/no-await-in-loop -- One submodule at a time.
    const present = await lstat(join(submodule, ".git")).catch(() => undefined);
    if (!present) continue;
    // oxlint-disable-next-line eslint/no-await-in-loop -- One submodule at a time.
    const failed = await filterNames(submodule, names);
    if (failed !== 0) return failed;
  }
  return 0;
}

// `git status` reads a file whose stat differs from the index through the clean filter the repository configures, which
// runs a command the checkout names. Each configured filter is given an empty command (git applies none) and made not
// required, so reading the checkout runs nothing it configures. A file a filter would change then reads as changed, which
// keeps the checkout. The overrides go through `GIT_CONFIG_KEY_n`: in `-c <key>=<value>` a filter name holding `=`
// ends the key early, and the override would miss it.
export async function gitWithoutFilters(cwd: string, ...args: string[]) {
  const names = new Set<string>();
  const failed = await filterNames(cwd, names);
  if (failed !== 0) return { code: failed, stdout: "" };
  const settings = [...names].flatMap((name) => [
    [`filter.${name}.clean`, ""],
    [`filter.${name}.smudge`, ""],
    [`filter.${name}.process`, ""],
    [`filter.${name}.required`, "false"],
  ]);
  const inherited = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  const env: Record<string, string> = {
    GIT_CONFIG_COUNT: String(inherited + settings.length),
  };
  for (const [index, [key = "", value = ""]] of settings.entries()) {
    env[`GIT_CONFIG_KEY_${inherited + index}`] = key;
    env[`GIT_CONFIG_VALUE_${inherited + index}`] = value;
  }
  return gitWith(cwd, args, env);
}

// The real path, or undefined when the path is missing; any other failure (EACCES, ELOOP) is a real error.
export async function realpathIfPresent(path: string) {
  try {
    return await realpath(path);
  } catch (error) {
    if (isMissing(error, { notADirectory: true })) return undefined;
    throw error;
  }
}

// The real path of a directory `git rev-parse` names from `cwd`, or undefined when git cannot name one.
async function revParsedPath(cwd: string, option: string) {
  const parsed = await git(cwd, "rev-parse", option);
  return parsed.code === 0
    ? realpathIfPresent(resolve(cwd, parsed.stdout.replace(/\n$/u, "")))
    : undefined;
}

// Every worktree of the run repository, itself included, inside the run directory.
export async function worktreeRoots(runDirectory: string, repository: string) {
  const listed = await git(repository, "worktree", "list", "--porcelain");
  if (listed.code !== 0) throw new NotCleanError("git worktree list failed");
  const roots = new Set<string>();
  const ownGitDirectory = await realpathIfPresent(join(repository, ".git"));
  for (const line of listed.stdout.split("\n"))
    if (line.startsWith("worktree ")) {
      const listedPath = line.slice("worktree ".length);
      // oxlint-disable-next-line eslint/no-await-in-loop -- One worktree at a time.
      const root = await realpathIfPresent(listedPath);
      if (root === undefined)
        throw new NotCleanError(`worktree ${listedPath} is missing`);
      if (!contains(runDirectory, root))
        throw new NotCleanError(
          `worktree ${root} is outside the run directory`,
        );
      // Without its `.git` file git answers for the parent repository, and with one that points elsewhere for that other
      // repository: neither index knows these files.
      if (
        // oxlint-disable-next-line eslint/no-await-in-loop -- One git process at a time.
        (await revParsedPath(root, "--show-toplevel")) !== root ||
        // oxlint-disable-next-line eslint/no-await-in-loop -- One git process at a time.
        (await revParsedPath(root, "--git-common-dir")) !== ownGitDirectory
      )
        throw new NotCleanError(`worktree ${root} is not its own git checkout`);
      roots.add(root);
    }
  return [...roots];
}

// Throws when git cannot show that every checkout is clean and the task ref still names the recorded head. In a root of
// `deletionsExpected` a file that is only missing from the work tree (`D` in the second column) does not count.
export async function assertClean(
  roots: string[],
  repository: string,
  taskRef: unknown,
  head: unknown,
  deletionsExpected: Set<string>,
) {
  for (const root of roots) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- One git process at a time.
    const status = await gitWithoutFilters(root, "status", "--porcelain");
    const work = status.stdout
      .split("\n")
      .filter(
        (line) =>
          line !== "" &&
          !(deletionsExpected.has(root) && line.startsWith(" D ")),
      );
    if (status.code !== 0 || work.length > 0)
      throw new NotCleanError(`${root} is not clean`);
  }
  if (typeof taskRef !== "string" || !taskRef.startsWith("refs/"))
    throw new NotCleanError("the task ref is not recorded");
  const ref = await git(repository, "rev-parse", "--verify", taskRef);
  if (ref.code !== 0 || ref.stdout.trim() !== head)
    throw new NotCleanError("the task ref does not point at the recorded head");
}

// A listed name is removable only when git ignores it and tracks nothing beneath it. The path is given to git as a
// literal: `./` keeps a name like `:(top)q` from being read as pathspec magic by `check-ignore`, which has no literal
// mode, and `ls-files` is told so by its magic.
export async function removableByGit(root: string, subpath: string) {
  const ignored = await git(root, "check-ignore", "-q", "--", `./${subpath}`);
  if (ignored.code === 1) return false;
  if (ignored.code !== 0) throw new NotCleanError("git check-ignore failed");
  // Case is ignored: on a case-insensitive disk the index can spell a directory otherwise than the disk does.
  const tracked = await git(
    root,
    "ls-files",
    "-z",
    "--",
    `:(icase,literal)${subpath}`,
  );
  if (tracked.code !== 0) throw new NotCleanError("git ls-files failed");
  return tracked.stdout === "";
}

// The entries of a directory, or undefined for one that cannot be listed. The removal can open such a directory and
// delete what is in it, so what it holds is unknown, not nothing.
async function listable(directory: string): Promise<Dirent[] | undefined> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "EACCES" || error.code === "EPERM")
    )
      return undefined;
    throw error;
  }
}

// Whether entries of the directory can be removed: the owner's write and search permission, as the process has it.
const changeable = (directory: string) =>
  access(directory, constants.W_OK | constants.X_OK).then(
    () => true,
    () => false,
  );

// A case-insensitive disk opens `.GIT` as `.git`; on any disk the name is taken for a repository.
export const isGitEntry = (name: string) => name.toLowerCase() === ".git";

// Why the tree may hold a repository: a `.git` entry anywhere in it, links not followed, or a directory in it that
// cannot be listed, returned as `unlisted`. Undefined when it holds none.
export async function repositoryHold(
  directory: string,
): Promise<{ unlisted?: string } | undefined> {
  const entries = await listable(directory);
  if (entries === undefined) return { unlisted: directory };
  for (const entry of entries) {
    if (isGitEntry(entry.name)) return {};
    if (!entry.isDirectory()) continue;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Walk one directory at a time.
    const hold = await repositoryHold(join(directory, entry.name));
    if (hold !== undefined) return hold;
  }
  return undefined;
}

/** Why a dependency directory stays, and what a person does to release it. */
export interface Hold {
  reason: string;
  remedy: string;
}

export const holdReasonText = (holds: Hold[]) =>
  holds.map((hold) => hold.reason).join(", ");

export const holdRemedies = (holds: Hold[]) =>
  [...new Set(holds.map((hold) => hold.remedy))].join("; ");

/**
 * The dependency directories of one checkout that can go (`found`). Another worktree or a nested repository (a `.git`
 * entry) is not walked, as this checkout's git says nothing of its files. A directory that may hold one is not removed
 * or walked; why is returned in `held`, and its run is then skipped.
 */
export async function findDependencyDirectories(root: string) {
  const found: string[] = [];
  const held: Hold[] = [];
  const walk = async (directory: string) => {
    const entries: Dirent[] = await readdir(directory, { withFileTypes: true });
    if (directory !== root && entries.some((entry) => isGitEntry(entry.name)))
      return;
    for (const entry of entries) {
      if (isGitEntry(entry.name)) continue;
      const path = join(directory, entry.name);
      const isLink = entry.isSymbolicLink();
      if (DEPENDENCY_NAMES.has(entry.name) && (isLink || entry.isDirectory())) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- One git process at a time.
        if (await removableByGit(root, relative(root, path))) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Look at one directory at a time.
          const hold = isLink ? undefined : await repositoryHold(path);
          // Removing the directory changes its parent, which prune does not own and does not open up.
          // oxlint-disable-next-line eslint/no-await-in-loop -- Look at one directory at a time.
          const parentOpen = await changeable(directory);
          // Both reasons are reported: one does not hide the other until the first is cleared.
          if (hold?.unlisted !== undefined)
            held.push({
              reason: `${hold.unlisted} cannot be listed`,
              remedy: `check ${hold.unlisted} for work worth keeping, then \`chmod u+rwx\` it`,
            });
          else if (hold !== undefined)
            held.push({
              reason: `${path} holds a git repository`,
              remedy: `check the repository in ${path} for work worth keeping, then move or remove it`,
            });
          if (!parentOpen)
            held.push({
              reason: `${directory} is read-only, so ${path} cannot be removed`,
              remedy: `restore write permission to ${directory}`,
            });
          if (hold === undefined && parentOpen) found.push(path);
          continue;
        }
      }
      if (entry.isDirectory())
        // oxlint-disable-next-line eslint/no-await-in-loop -- Walk one directory at a time.
        await walk(path);
    }
  };
  await walk(root);
  return { found, held };
}
