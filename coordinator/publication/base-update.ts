// Merging the base's current tip into a run's commits, for a run whose push GitHub refused because the base moved.
// Private to `coordinator/publication.ts` through `git-publisher.ts`.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostGit } from "../host-git.ts";
import type { BaseUpdate } from "../run-flow-types.ts";
import type { createGuardedGit } from "./guarded-git.ts";

// The coordinator's commits carry its own identity, whatever the checkout configures.
const IDENTITY = [
  "-c",
  "user.name=software-factory",
  "-c",
  "user.email=software-factory@users.noreply.github.com",
];

/**
 * Fetches the tip of `base` from `destination` into the run repository `home` and merges it into `commit` with a merge
 * commit made in a throwaway worktree, never rewriting the run's commits. `merged` carries the new commit and the tip it
 * holds; `conflict` the conflicted files, with nothing kept; `up-to-date` means `commit` already holds the tip.
 */
export async function mergeBaseTip({
  run,
  home,
  destination,
  commit,
  base,
}: {
  run: ReturnType<typeof createGuardedGit>;
  home: string;
  destination: string;
  commit: string;
  base: string;
}): Promise<BaseUpdate> {
  const tipRef = "refs/factory/publication-base";
  await run(
    [
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      destination,
      `+refs/heads/${base}:${tipRef}`,
    ],
    home,
  );
  const baseTip = hostGit(home, "rev-parse", `${tipRef}^{commit}`);
  try {
    hostGit(home, "merge-base", "--is-ancestor", baseTip, commit);
    return { result: "up-to-date", baseTip };
  } catch {
    // The tip is not in the commit's history: merge it.
  }
  const worktree = await mkdtemp(join(tmpdir(), "factory-base-update-"));
  try {
    hostGit(home, "worktree", "add", "--detach", worktree, commit);
    try {
      hostGit(
        worktree,
        ...IDENTITY,
        "merge",
        "--no-ff",
        "--no-commit",
        "--no-edit",
        baseTip,
      );
    } catch (error) {
      const files = hostGit(worktree, "diff", "--name-only", "--diff-filter=U")
        .split("\n")
        .filter(Boolean);
      if (files.length === 0) throw error;
      return { result: "conflict", baseTip, files };
    }
    hostGit(
      worktree,
      ...IDENTITY,
      "commit",
      "--no-verify",
      "-q",
      "-m",
      `Merge ${base} into the run's commits`,
    );
    return {
      result: "merged",
      commit: hostGit(worktree, "rev-parse", "HEAD"),
      baseTip,
    };
  } finally {
    await rm(worktree, { recursive: true, force: true });
    hostGit(home, "worktree", "prune");
  }
}
