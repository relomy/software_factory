import { existsSync, realpathSync } from "node:fs";
import { hostGit } from "../host-git.ts";
import { containsPath, taskWorktreeRoot } from "./verification.ts";

// Removes the task workspace recorded for a run, so a retry opens a fresh one; the task branch and the repository stay.
// Only a registered worktree that really sits under the task worktree root is removed; any other recorded path is
// left alone. A repository or workspace that is already gone, or no run repository, is success; any git failure
// (a locked worktree, a permission error) surfaces.
export function discardTaskWorkspace(
  run: { repositoryPath: string; taskWorkspace?: string } | undefined,
) {
  if (!run) return;
  let repository: string;
  try {
    repository = realpathSync(run.repositoryPath);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (run.taskWorkspace && existsSync(run.taskWorkspace)) {
    const workspace = realpathSync(run.taskWorkspace);
    const root = realpathOrSelf(taskWorktreeRoot(repository));
    if (
      workspace !== root &&
      containsPath(root, workspace) &&
      registered(repository).includes(workspace)
    )
      hostGit(repository, "worktree", "remove", "--force", workspace);
  }
  hostGit(repository, "worktree", "prune");
}

// The worktrees git has registered, by real path: asked of git, so no message text or locale is matched.
function registered(repository: string) {
  return hostGit(repository, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => realpathOrSelf(line.slice("worktree ".length)));
}

function realpathOrSelf(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function isMissing(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}
