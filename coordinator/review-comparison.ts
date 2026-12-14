import { execFileSync } from "node:child_process";
import { gitChildEnv } from "./git-env.ts";
import { gitFailureReason } from "./push-output.ts";

// A guarded run's host access: extra git env, the check that the run is still active, and its refusal.
interface ComparisonAccess {
  env?: Record<string, string | undefined>;
  assertActive(repositoryPath: string): unknown;
  reject(reason?: string): unknown;
}

// What a PR-head review compares. The run starts at the pull request's head (pinned for the publication
// guards), but the reviewer must see the pull request's changes: the merge-base of that head and the tip of
// the PR's own target branch, fetched from origin now. A three-dot diff from that merge-base shows only the
// PR's changes, even when the target branch moved on after the branch point.
//   -> { targetBranch, targetTip, mergeBase, head, diffEmpty }
export function resolveReviewComparison({
  repositoryPath,
  head,
  baseBranch,
  access,
}: {
  repositoryPath: string;
  head: string;
  baseBranch?: string;
  access?: ComparisonAccess;
}) {
  if (!baseBranch)
    throw new Error(
      "The pull request record has no base branch to review against",
    );
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: repositoryPath,
      env: gitChildEnv({ ...process.env, ...access?.env }),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  access?.assertActive(repositoryPath);
  try {
    git([
      "fetch",
      ...(access ? ["--no-recurse-submodules"] : []),
      "origin",
      `refs/heads/${baseBranch}`,
    ]);
  } catch (error) {
    if (access) throw access.reject(gitFailureReason(error));
    throw error;
  }
  const targetTip = git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
  let mergeBase: string;
  try {
    mergeBase = git(["merge-base", head, targetTip]);
  } catch {
    throw new Error(
      `Pull request head ${head} and ${baseBranch} at ${targetTip} have no common ancestor, so there is no pull request diff to review`,
    );
  }
  return {
    targetBranch: baseBranch,
    targetTip,
    mergeBase,
    head,
    diffEmpty:
      git(["rev-parse", `${mergeBase}^{tree}`]) ===
      git(["rev-parse", `${head}^{tree}`]),
  };
}
