// Whether a run's checkout (`runtime/<run>/repository/`) holds anything worth keeping, for `prune --remove-checkouts`.
// Private to `prune.ts`. Every doubt is a reason to keep: this module returns why the checkout stays, or undefined when
// nothing in it is work. It reads git and the disk and removes nothing. Git runs as in `run-git.ts`: no optional locks and
// no fsmonitor, and no hook is run by any command used here.
//
// "Published" is decided from the saved records of the run, never from the remote-tracking refs of the checkout (the run
// repository has no remote, and a stale remote-tracking ref proves nothing): a commit is published when the coordinator
// recorded pushing it with a pull request (`publication.commit` beside `publication.pullRequest`), or when it is part
// of the history the run started from (`runRepository.startingCommit`). A commit is covered when it is that commit or
// an ancestor of it. A squash-merged branch is therefore published, whether or not it was deleted afterwards.
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { errorMessageText } from "../error-output.ts";
import { isMissing } from "../missing-file.ts";
import { contains } from "../prune-storage.ts";
import {
  DEPENDENCY_NAMES,
  git,
  gitListing,
  gitWithoutFilters,
  isGitEntry,
  realpathIfPresent,
  worktreeRoots,
} from "./run-git.ts";

/** The commits the saved records of a run call published or the starting point. */
export interface CheckoutFacts {
  published: string[];
  started: string[];
}

/** The suffix a checkout gets when its removal starts; the rename is atomic, so `repository/` is whole or gone. */
export const REMOVING_SUFFIX = ".removing";

const OBJECT_NAME = /^[0-9a-f]{40}([0-9a-f]{24})?$/u;
const PROJECT_FILE = /\.(cs|fs|vb)proj$/iu;
// Names that mark a git directory with an operation in progress.
const IN_PROGRESS = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "BISECT_START",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
];

export const pathExists = (path: string) =>
  lstat(path).then(
    () => true,
    (error: unknown) => {
      if (isMissing(error, { notADirectory: true })) return false;
      throw error;
    },
  );

// A directory in the checkout with a `.git` entry is another repository unless it is a worktree the run repository lists.
// A directory that cannot be read may hold one, so it keeps the checkout.
async function repositoryInside(
  repository: string,
  roots: Set<string>,
): Promise<string | undefined> {
  const walk = async (directory: string): Promise<string | undefined> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      return `${directory} cannot be read (${errorMessageText(error)})`;
    }
    for (const entry of entries) {
      if (isGitEntry(entry.name)) {
        if (directory === repository && entry.name === ".git") continue;
        // oxlint-disable-next-line eslint/no-await-in-loop -- One directory at a time.
        if (!roots.has((await realpathIfPresent(directory)) ?? directory))
          return `${directory} holds another git repository`;
        continue;
      }
      if (entry.isDirectory()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Walk one directory at a time.
        const found = await walk(join(directory, entry.name));
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };
  return walk(repository);
}

// Whether an ignored path is regenerable or build output: below a directory prune removes, or below a .NET `bin` or `obj`
// whose parent holds a project file.
async function regenerable(root: string, path: string) {
  const parts = path.replace(/\/$/u, "").split("/");
  const last = parts.length - 1;
  for (const [index, name] of parts.entries()) {
    const full = join(root, ...parts.slice(0, index + 1));
    if (DEPENDENCY_NAMES.has(name)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One path at a time.
      if (index < last || (await lstat(full)).isSymbolicLink()) return true;
    }
    if ((name === "bin" || name === "obj") && index < last) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One path at a time.
      const siblings = await readdir(join(root, ...parts.slice(0, index)));
      if (siblings.some((sibling) => PROJECT_FILE.test(sibling))) return true;
    }
  }
  return false;
}

// Why one checkout (the repository or a worktree of it) holds work: staged, unstaged or untracked files, a path marked so
// that status hides its edits, or an ignored file that is not regenerable. Another worktree of the repository, ignored in this one, is judged on its own.
async function workInTree(root: string, roots: Set<string>) {
  const status = await gitWithoutFilters(
    root,
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignore-submodules=none",
  );
  if (status.code !== 0) return `${root}: git status failed`;
  if (status.stdout !== "") return `${root} is not clean`;
  // `git status` says nothing of an edit to a path marked skip-worktree or assume-unchanged: `ls-files -v` tags such a path
  // with a letter other than `H`.
  const tagged = await gitListing(root, "ls-files", "-v", "-z");
  if (tagged.code !== 0) return `${root}: git ls-files failed`;
  const hidden = tagged.stdout
    .split("\0")
    .find((entry) => entry !== "" && !entry.startsWith("H "));
  if (hidden !== undefined)
    return `${root} marks a path to be ignored by git status: ${hidden.slice(2)}`;
  const ignored = await gitListing(
    root,
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
  );
  if (ignored.code !== 0) return `${root}: git ls-files failed`;
  for (const path of ignored.stdout.split("\0")) {
    if (path === "") continue;
    // oxlint-disable-next-line eslint/no-await-in-loop -- One path at a time.
    const real = await realpathIfPresent(join(root, path));
    if (real !== undefined && roots.has(real)) continue;
    // oxlint-disable-next-line eslint/no-await-in-loop -- One path at a time.
    if (!(await regenerable(root, path)))
      return `${root} holds an ignored file that is not regenerable: ${path}`;
  }
  return undefined;
}

// Lock files and operations in progress in the git directories (the repository's and each worktree's). The object store
// is not walked: it is large, and git keeps no lock there that matters to a checkout that is never used again.
async function gitDirectoryState(common: string) {
  const directories = [common];
  const worktrees = join(common, "worktrees");
  if (await pathExists(worktrees))
    for (const name of await readdir(worktrees))
      directories.push(join(worktrees, name));
  const lockOrOperation = async (
    directory: string,
  ): Promise<string | undefined> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.name.endsWith(".lock") || entry.name === "gc.pid")
        return `${path} is a lock file`;
      if (directory === common && entry.name === "objects") continue;
      if (entry.isDirectory()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- One directory at a time.
        const found = await lockOrOperation(path);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };
  for (const directory of directories) {
    for (const name of IN_PROGRESS)
      // oxlint-disable-next-line eslint/no-await-in-loop -- One path at a time.
      if (await pathExists(join(directory, name)))
        return `${join(directory, name)} shows an operation in progress`;
    // oxlint-disable-next-line eslint/no-await-in-loop -- One directory at a time.
    const found = await lockOrOperation(directory);
    if (found !== undefined) return found;
  }
  return undefined;
}

// Whether any other run repository borrows this one's objects. A sibling that cannot be examined is taken to.
async function borrowedBy(runtime: string, repository: string) {
  const objects = await realpath(join(repository, ".git", "objects"));
  for (const name of await readdir(runtime)) {
    const alternates = join(
      runtime,
      name,
      "repository",
      ".git",
      "objects",
      "info",
      "alternates",
    );
    if (alternates.startsWith(`${repository}/`)) continue;
    let text: string;
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One checkout at a time.
      text = await readFile(alternates, "utf8");
    } catch (error) {
      if (isMissing(error, { notADirectory: true })) continue;
      return `${alternates} cannot be read (${errorMessageText(error)})`;
    }
    for (const line of text.split("\n"))
      if (line.trim() !== "") {
        // oxlint-disable-next-line eslint/no-await-in-loop -- One path at a time.
        const lent = await realpathIfPresent(
          resolve(dirname(alternates), "..", line.trim()),
        );
        if (lent === undefined || lent === objects)
          return `${alternates} borrows the objects of this checkout`;
      }
  }
  return undefined;
}

// Commits the checkout holds that no record calls published or the starting point: any ref, the head of the repository
// and of each worktree, a stash, or an entry of a reflog.
async function unpublishedCommit(
  repository: string,
  roots: string[],
  facts: CheckoutFacts,
) {
  const covered = [...facts.published, ...facts.started];
  if (!covered.every((name) => OBJECT_NAME.test(name)))
    return "a saved record names a commit that is not an object name";
  const heads: string[] = [];
  for (const root of roots) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- One git process at a time.
    const head = await git(root, "rev-parse", "--verify", "HEAD^{commit}");
    if (head.code !== 0) return `${root} has no commit at its HEAD`;
    heads.push(head.stdout.trim());
  }
  const listed = await git(
    repository,
    "rev-list",
    "--max-count=1",
    "--all",
    "--reflog",
    ...heads,
    "--not",
    ...covered,
  );
  if (listed.code !== 0)
    return "git cannot compare its commits with the published ones";
  return listed.stdout === ""
    ? undefined
    : `commit ${listed.stdout.slice(0, 12)} is not published and not the start of the run`;
}

/**
 * Why `repository` stays, or undefined when it holds no work. Anything git or the disk cannot answer is a reason to
 * keep it, never an error.
 */
export async function checkoutHold(
  runDirectory: string,
  repository: string,
  facts: CheckoutFacts,
): Promise<string | undefined> {
  try {
    const stats = await lstat(repository);
    if (!stats.isDirectory() || stats.isSymbolicLink())
      return `${repository} is not a plain directory`;
    const roots = await worktreeRoots(runDirectory, repository);
    // A worktree outside the checkout would be left without its git directory.
    const outside = roots.find((root) => !contains(repository, root));
    if (outside !== undefined)
      return `worktree ${outside} is outside the checkout`;
    const rootSet = new Set(roots);
    const inside = await repositoryInside(repository, rootSet);
    if (inside !== undefined) return inside;
    for (const root of roots) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One checkout at a time.
      const work = await workInTree(root, rootSet);
      if (work !== undefined) return work;
    }
    const common = join(repository, ".git");
    const state = await gitDirectoryState(common);
    if (state !== undefined) return state;
    const stash = await git(
      repository,
      "rev-parse",
      "--verify",
      "--quiet",
      "refs/stash",
    );
    if (stash.code === 0) return "it holds a stash";
    const unpublished = await unpublishedCommit(repository, roots, facts);
    if (unpublished !== undefined) return unpublished;
    return await borrowedBy(dirname(runDirectory), repository);
  } catch (error) {
    return `it could not be judged: ${errorMessageText(error)}`;
  }
}
