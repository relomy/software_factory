// Host Git tool resolution, task-branch pinning and repository snapshots. Each takes its Git tool path as a parameter.
import { execFileSync } from "node:child_process";
import { gitChildEnv } from "./git-env.mjs";

export async function captureRepositorySnapshot(repositoryPath, gitToolPath) {
  const git = (args) =>
    execFileSync(gitToolPath, args, {
      cwd: repositoryPath,
      encoding: "utf8",
      env: gitChildEnv(),
    }).trim();
  const head = git(["rev-parse", "HEAD"]);
  const status = git(["status", "--porcelain=v1", "--untracked-files=all"]);
  const lines = status ? status.split("\n") : [];
  return {
    head,
    status,
    dirty: lines.length > 0,
    changedPaths: lines.map((line) => ({
      status: line.slice(0, 2),
      path: line.slice(3),
      kind: line.startsWith("??") ? "untracked" : "tracked-change",
    })),
  };
}

// Production default: macOS Command Line Tools Git via xcrun. Tests inject a different resolver.
export function resolveCommandLineToolsGit(execFile = execFileSync) {
  const gitToolPath = execFile("/usr/bin/xcrun", ["--find", "git"], {
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();
  if (!gitToolPath.startsWith("/Library/Developer/CommandLineTools/usr/bin/")) {
    throw new Error("xcrun did not resolve Git inside Command Line Tools");
  }
  return gitToolPath;
}

export function ensureLocalBranch(
  gitToolPath,
  repositoryPath,
  branch,
  startPoint = `refs/remotes/origin/${branch}`
) {
  const localRefs = execFileSync(
    gitToolPath,
    ["branch", "--list", "--format=%(refname)", branch],
    {
      cwd: repositoryPath,
      encoding: "utf8",
      env: gitChildEnv(),
    }
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  const expectedHead = execFileSync(gitToolPath, ["rev-parse", startPoint], {
    cwd: repositoryPath,
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();
  if (localRefs.includes(`refs/heads/${branch}`)) {
    const actualHead = execFileSync(gitToolPath, ["rev-parse", branch], {
      cwd: repositoryPath,
      encoding: "utf8",
      env: gitChildEnv(),
    }).trim();
    if (actualHead !== expectedHead)
      throw new Error(
        `Task branch ${branch} is at ${actualHead}, expected pinned base ${expectedHead}`
      );
    return;
  }
  execFileSync(gitToolPath, ["branch", branch, expectedHead], {
    cwd: repositoryPath,
    env: gitChildEnv(),
  });
}
