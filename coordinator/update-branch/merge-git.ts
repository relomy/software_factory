// The git work of `update-branch`: the merge in a throwaway worktree and the guards on what is about to be pushed.
// Private to `coordinator/update-branch.ts`.
import { copyFileSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Host git in a directory: its trimmed stdout, or a throw on a non-zero exit. */
export type Git = (cwd: string, ...args: string[]) => string;

const WORKFLOWS = ".github/workflows/";

// The coordinator's commits carry its own identity, whatever the checkout configures.
const IDENTITY = [
  "-c",
  "user.name=software-factory",
  "-c",
  "user.email=software-factory@users.noreply.github.com",
];

const MARKER = /^(?:<{7}(?: |$)|>{7}(?: |$)|={7}$)/mu;

const lines = (text: string) => text.split("\n").filter(Boolean);

/** Whether a git command that answers by its exit code succeeded. */
export function succeeds(git: Git, cwd: string, ...args: string[]) {
  try {
    git(cwd, ...args);
    return true;
  } catch {
    return false;
  }
}

/** The workflow files the base changed since the merge-base and the head does not already have as the base has them:
 * the files a merge would bring into the branch. */
export function workflowFilesBrought(
  git: Git,
  repository: string,
  {
    head,
    baseTip,
    mergeBase,
  }: Record<"head" | "baseTip" | "mergeBase", string>,
) {
  return lines(
    git(
      repository,
      "diff",
      "--name-only",
      "--no-renames",
      mergeBase,
      baseTip,
      "--",
      WORKFLOWS,
    ),
  ).filter(
    (file) =>
      !succeeds(git, repository, "diff", "--quiet", head, baseTip, "--", file),
  );
}

/** The workflow files the merge in the worktree changes in the branch: what the staged merge result differs from HEAD in
 * under `.github/workflows/`. Unlike the pre-merge check this follows renames, so a base edit that git applies to a
 * workflow file the pull request moved there is seen too; an unmerged path counts. */
export function workflowFilesInMerge(git: Git, worktree: string) {
  return lines(
    git(
      worktree,
      "diff",
      "--cached",
      "--name-only",
      "--no-renames",
      "HEAD",
      "--",
      WORKFLOWS,
    ),
  );
}

/** Merges the base tip into the worktree's head and stops before the commit. Returns the conflicted files, none for a
 * clean merge. */
export function startMerge(git: Git, worktree: string, baseTip: string) {
  const merged = succeeds(
    git,
    worktree,
    ...IDENTITY,
    "merge",
    "--no-ff",
    "--no-commit",
    "--no-edit",
    baseTip,
  );
  const conflicted = lines(
    git(worktree, "diff", "--name-only", "--diff-filter=U"),
  );
  if (!merged && conflicted.length === 0)
    throw new Error(`git merge of ${baseTip} failed without a conflict`);
  return conflicted;
}

/** The first problem with what the model left, or undefined when the worktree is a merge ready to commit. The
 * conflicted files are staged here: the model edits files and the coordinator does the rest. */
export function resolutionProblem(
  git: Git,
  worktree: string,
  {
    head,
    baseTip,
    conflicted,
  }: { head: string; baseTip: string; conflicted: string[] },
) {
  if (
    git(worktree, "rev-parse", "HEAD") !== head ||
    !succeeds(
      git,
      worktree,
      "rev-parse",
      "-q",
      "--verify",
      `MERGE_HEAD^{commit}`,
    ) ||
    git(worktree, "rev-parse", "MERGE_HEAD") !== baseTip
  )
    return "the model committed or abandoned the merge, so HEAD is no longer the pull request head with the base tip being merged";
  const marked = conflicted.filter((file) => {
    try {
      return MARKER.test(readFileSync(join(worktree, file), "utf8"));
    } catch {
      return false;
    }
  });
  if (marked.length) return `a conflict marker remains in ${marked.join(", ")}`;
  git(worktree, "add", "-A", "--", ...conflicted);
  const unmerged = [
    ...new Set(
      lines(git(worktree, "ls-files", "-u")).map((entry) =>
        entry.split("\t").slice(1).join("\t"),
      ),
    ),
  ];
  if (unmerged.length)
    return `an unmerged path remains: ${unmerged.join(", ")}`;
  const stray = lines(git(worktree, "status", "--porcelain")).filter(
    (entry) => entry[1] !== " ",
  );
  if (stray.length)
    return `the model changed files outside the merge: ${stray.map((entry) => entry.slice(3)).join(", ")}`;
  return undefined;
}

/** Commits the merge and checks its parents are exactly the head and the base tip, in that order. */
export function commitMerge(
  git: Git,
  worktree: string,
  {
    head,
    baseTip,
    message,
  }: { head: string; baseTip: string; message: string },
) {
  // The merge commit's setup and checks run before it is pushed, so the target's commit hooks are not run here.
  git(worktree, ...IDENTITY, "commit", "--no-verify", "-q", "-m", message);
  const commit = git(worktree, "rev-parse", "HEAD");
  const parents = git(worktree, "rev-list", "--parents", "-n", "1", commit)
    .split(" ")
    .slice(1);
  if (parents.length !== 2 || parents[0] !== head || parents[1] !== baseTip)
    throw new Error(
      `the merge commit's parents are ${parents.join(" ")}, not the pull request head ${head} and the base tip ${baseTip}`,
    );
  return commit;
}

const HISTORY_LIMIT = 50;

/** What each side did to the conflicted files since they diverged: the pull request's commits and the base's. */
export function sideHistory(
  git: Git,
  repository: string,
  {
    mergeBase,
    head,
    baseTip,
    files,
  }: { mergeBase: string; head: string; baseTip: string; files: string[] },
) {
  const log = (tip: string) =>
    git(
      repository,
      "log",
      "--no-merges",
      `--max-count=${HISTORY_LIMIT}`,
      "--format=%h %an: %s",
      `${mergeBase}..${tip}`,
      "--",
      ...files,
    );
  return { pullRequest: log(head), base: log(baseTip) };
}

/** The resolution as a person would review it: the merge commit against what each parent's merge would have left. */
export function remergeDiff(git: Git, repository: string, commit: string) {
  return git(repository, "show", "--remerge-diff", "--format=", commit);
}

/** A conflicted file the model is not asked about, with why: these are choices for the owner, not text to combine. */
export interface OwnerChoice {
  file: string;
  kind:
    | "binary"
    | "git left no conflict markers: a link, a submodule or a file its attributes merge as binary"
    | "deleted on the pull request and changed on the base"
    | "deleted on the base and changed on the pull request";
}

// Git's own test for a binary file: a NUL byte in the first 8000 bytes.
const BINARY_PREFIX = 8000;

function unmergedStages(git: Git, worktree: string) {
  const stages = new Map<string, Map<number, string>>();
  for (const entry of lines(git(worktree, "ls-files", "-u"))) {
    const [meta = "", ...path] = entry.split("\t");
    const [, object = "", stage = ""] = meta.split(" ");
    const file = path.join("\t");
    const found = stages.get(file) ?? new Map<number, string>();
    stages.set(file, found.set(Number(stage), object));
  }
  return stages;
}

// Whether git left a text conflict in the file: a regular file with conflict markers. A link, a submodule or a file
// that attributes (`-merge`, `binary`) make git merge as binary holds none, so there is nothing for a model to combine.
function holdsTextConflict(worktree: string, file: string) {
  try {
    const path = join(worktree, file);
    return lstatSync(path).isFile() && MARKER.test(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
}

/** The conflicted files that go to the owner without the model: a binary file, one git left without conflict markers, or
 * one deleted on one side and changed on the other. Read from the merge's unmerged stages (1 the common ancestor, 2 the
 * pull request's, 3 the base's). */
export function ownerChoices(git: Git, worktree: string, conflicted: string[]) {
  const stages = unmergedStages(git, worktree);
  const choices: OwnerChoice[] = [];
  for (const file of conflicted) {
    const found = stages.get(file) ?? new Map<number, string>();
    if (!found.has(2) && found.has(3))
      choices.push({
        file,
        kind: "deleted on the pull request and changed on the base",
      });
    else if (found.has(2) && !found.has(3))
      choices.push({
        file,
        kind: "deleted on the base and changed on the pull request",
      });
    else if (
      [...found.values()].some((object) => {
        try {
          return git(worktree, "cat-file", "blob", object)
            .slice(0, BINARY_PREFIX)
            .includes("\0");
        } catch {
          // Too large to read here: not a text resolution either.
          return true;
        }
      })
    )
      choices.push({ file, kind: "binary" });
    else if (!holdsTextConflict(worktree, file))
      choices.push({
        file,
        kind: "git left no conflict markers: a link, a submodule or a file its attributes merge as binary",
      });
  }
  return choices;
}

/** A commit the model phase can start from: the head's tree with the conflicted files as the merge left them, markers
 * included, and the head and the base tip as parents. It is a throwaway local commit, never pushed. `scratch` is a path
 * for the worktree that builds it, removed again here. */
export function conflictSnapshot(
  git: Git,
  repository: string,
  worktree: string,
  {
    head,
    baseTip,
    conflicted,
    scratch,
  }: { head: string; baseTip: string; conflicted: string[]; scratch: string },
) {
  git(repository, "worktree", "add", "--detach", scratch, head);
  try {
    for (const file of conflicted) {
      mkdirSync(dirname(join(scratch, file)), { recursive: true });
      copyFileSync(join(worktree, file), join(scratch, file));
    }
    git(scratch, "add", "-A", "--", ...conflicted);
    return git(
      repository,
      ...IDENTITY,
      "commit-tree",
      git(scratch, "write-tree"),
      "-p",
      head,
      "-p",
      baseTip,
      "-m",
      "Conflict snapshot",
    );
  } finally {
    succeeds(git, repository, "worktree", "remove", "--force", scratch);
    succeeds(git, repository, "worktree", "prune");
  }
}
