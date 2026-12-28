import { execFileSync } from "node:child_process";
import type { StdioOptions } from "node:child_process";
import { gitChildEnv } from "./git-env.ts";

const QUIET_STDIO: StdioOptions = ["ignore", "pipe", "pipe"];

// Runs host git in `cwd` and returns trimmed stdout. Repository-locating
// GIT_* variables are stripped from the child environment. A non-zero exit
// throws the execFileSync error (stderr is available on it).
//
// `stderr: "passthrough"` keeps Node's default stdio, which also writes the
// child's stderr to this process; the default captures it quietly.
export function createHostGit({
  stderr = "capture",
  maxBuffer,
}: {
  stderr?: "capture" | "passthrough";
  /** The most stdout bytes held; Node's default (1 MiB) when absent. */
  maxBuffer?: number;
} = {}) {
  const stdio = stderr === "passthrough" ? undefined : QUIET_STDIO;
  return function hostGit(cwd: string, ...args: string[]) {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: gitChildEnv(),
      stdio,
      ...(maxBuffer === undefined ? {} : { maxBuffer }),
    }).trim();
  };
}

export const hostGit = createHostGit();
export function repositorySlug(repoPath: string) {
  const remote = hostGit(repoPath, "remote", "get-url", "origin");
  const match = remote.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/);
  if (!match)
    throw new Error(
      `Could not infer GitHub owner/repository from origin: ${remote}`,
    );
  return match[1];
}
export const hostGitPassthroughStderr = createHostGit({
  stderr: "passthrough",
});
