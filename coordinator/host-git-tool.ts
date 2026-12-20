// Host Git tool resolution, task-branch pinning and repository snapshots. Each takes its Git tool path as a parameter.
import { execFile, execFileSync } from "node:child_process";
import type { ExecFileOptions } from "node:child_process";
import { promisify } from "node:util";
import { gitChildEnv } from "./git-env.ts";

const execFileAsync = promisify(execFile);

export function createHostGitExecutor(gitToolPath: string) {
  return async (args: string[], options?: ExecFileOptions) =>
    (
      await execFileAsync(gitToolPath, args, { ...options, encoding: "utf8" })
    ).stdout.toString();
}

export async function captureRepositorySnapshot(
  repositoryPath: string,
  gitToolPath: string,
) {
  const git = (args: string[]) =>
    execFileSync(gitToolPath, args, {
      cwd: repositoryPath,
      encoding: "utf8",
      env: gitChildEnv(),
    }).trimEnd();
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
export function resolveCommandLineToolsGit(execute = execFileSync) {
  const gitToolPath = execute("/usr/bin/xcrun", ["--find", "git"], {
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();
  if (!gitToolPath.startsWith("/Library/Developer/CommandLineTools/usr/bin/")) {
    throw new Error("xcrun did not resolve Git inside Command Line Tools");
  }
  return gitToolPath;
}

export function ensureLocalBranch(
  gitToolPath: string,
  repositoryPath: string,
  branch: string,
  startPoint: string = `refs/remotes/origin/${branch}`,
) {
  const localRefs = execFileSync(
    gitToolPath,
    ["branch", "--list", "--format=%(refname)", branch],
    {
      cwd: repositoryPath,
      encoding: "utf8",
      env: gitChildEnv(),
    },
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
        `Task branch ${branch} is at ${actualHead}, expected pinned base ${expectedHead}`,
      );
    return;
  }
  execFileSync(gitToolPath, ["branch", branch, expectedHead], {
    cwd: repositoryPath,
    env: gitChildEnv(),
  });
}
