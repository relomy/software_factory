// The two git operations of a run that ended at its deadline: the commits on the task ref after the published commit,
// and their push with no validation, no hook and a lease on the commit the pull request is at, killed after a time limit.
// A commit that does not build on the published one is refused.
// Private to `git-publisher.ts`, which exposes them as `unpushedCommits` and `pushUnchecked`.

import { hostGit } from "../host-git.ts";
import type { createGuardedGit } from "./guarded-git.ts";

/** The commits on the run repository's task ref after `ancestor`, oldest first, each with its subject. */
export async function commitsAfter({
  ancestor,
  runRepository,
}: {
  ancestor: string;
  runRepository: { repositoryPath: string; taskRef: string };
}) {
  return hostGit(
    runRepository.repositoryPath,
    "log",
    "--reverse",
    "--format=%H%x00%s",
    `${ancestor}..${runRepository.taskRef}`,
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, subject, ...extra] = line.split("\0");
      if (!sha || subject === undefined || extra.length > 0)
        throw new Error("git log returned a commit line that cannot be read");
      return { sha, subject };
    });
}

/** What an unchecked push is asked to do. */
export interface UncheckedPush {
  run: ReturnType<typeof createGuardedGit>;
  destination: () => Promise<string>;
  branch: string;
  commit: string;
  /** The commit the remote branch must be at; a branch that moved is not overwritten. */
  expectedRemoteSha: string;
  runRepository: { repositoryPath: string };
  timeoutMs: number;
}

export async function uncheckedPush({
  run,
  destination,
  branch,
  commit,
  expectedRemoteSha,
  runRepository,
  timeoutMs,
}: UncheckedPush) {
  const ref = `refs/heads/${branch}`;
  // The lease alone would let a commit that rewrote the published one replace it on the pull request.
  try {
    await run(
      ["merge-base", "--is-ancestor", expectedRemoteSha, commit],
      runRepository.repositoryPath,
    );
  } catch {
    throw new Error(
      `Commit ${commit} does not descend from the published commit ${expectedRemoteSha}; nothing was pushed`,
    );
  }
  await run(
    [
      "push",
      "--no-verify",
      "--recurse-submodules=no",
      "--porcelain",
      `--force-with-lease=${ref}:${expectedRemoteSha}`,
      await destination(),
      `${commit}:${ref}`,
    ],
    runRepository.repositoryPath,
    { transport: "unchecked-push", timeoutMs },
  );
  return { branch, commit };
}
