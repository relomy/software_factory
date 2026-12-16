import { existsSync, realpathSync } from "node:fs";
import { hostGit } from "../host-git.ts";
import { containsPath } from "./verification.ts";

// Removes the task workspace recorded for a run, so a retry opens a fresh one; the task branch and the repository stay.
// Only a path that really is inside the run repository, and is not the repository itself, is removed; any other
// recorded path is left alone. Already gone, or no longer a working tree, is success; any other git failure (a locked
// worktree, a permission error) surfaces.
export function discardTaskWorkspace(run: {
  repositoryPath: string;
  taskWorkspace?: string;
}) {
  const repository = realpathSync(run.repositoryPath);
  if (run.taskWorkspace && existsSync(run.taskWorkspace)) {
    const workspace = realpathSync(run.taskWorkspace);
    if (workspace === repository || !containsPath(repository, workspace))
      return;
    try {
      hostGit(repository, "worktree", "remove", "--force", workspace);
    } catch (error) {
      if (!/is not a working tree/u.test(stderrOf(error))) throw error;
    }
  }
  hostGit(repository, "worktree", "prune");
}

function stderrOf(error: unknown) {
  const stderr =
    typeof error === "object" && error !== null && "stderr" in error
      ? error.stderr
      : undefined;
  return typeof stderr === "string" || Buffer.isBuffer(stderr)
    ? String(stderr)
    : "";
}
