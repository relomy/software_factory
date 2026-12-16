import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { hostGit } from "./host-git.ts";

export interface CoordinatorRevision {
  coordinatorCommit: string;
  coordinatorDirty: boolean | null;
}

const UNKNOWN: CoordinatorRevision = {
  coordinatorCommit: "unknown",
  coordinatorDirty: null,
};

const coordinatorDirectory = dirname(fileURLToPath(import.meta.url));

// The software_factory revision this coordinator process runs from: the full HEAD SHA and whether the working tree
// has uncommitted changes. It reads the checkout holding this source file, never the target repository's working
// directory. Any failure (not a checkout, git missing) yields `"unknown"` and `null`; it never throws and carries no
// path or other identifier.
export function resolveCoordinatorRevision(
  directory: string = coordinatorDirectory,
  git: (cwd: string, ...args: string[]) => string = hostGit,
): CoordinatorRevision {
  try {
    const commit = git(directory, "rev-parse", "HEAD");
    if (!/^[0-9a-f]{40,64}$/.test(commit)) return { ...UNKNOWN };
    const dirty = git(directory, "status", "--porcelain") !== "";
    return { coordinatorCommit: commit, coordinatorDirty: dirty };
  } catch {
    return { ...UNKNOWN };
  }
}
