import { execFileSync } from "node:child_process";
import { gitChildEnv } from "./git-env.mjs";

const QUIET_STDIO = ["ignore", "pipe", "pipe"];

// Runs host git in `cwd` and returns trimmed stdout. Repository-locating
// GIT_* variables are stripped from the child environment. A non-zero exit
// throws the execFileSync error (stderr is available on it).
//
// `stderr: "passthrough"` keeps Node's default stdio, which also writes the
// child's stderr to this process; the default captures it quietly.
export function createHostGit({ stderr = "capture" } = {}) {
  const stdio = stderr === "passthrough" ? undefined : QUIET_STDIO;
  return function hostGit(cwd, ...args) {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: gitChildEnv(),
      stdio,
    }).trim();
  };
}

export const hostGit = createHostGit();
export const hostGitPassthroughStderr = createHostGit({
  stderr: "passthrough",
});
