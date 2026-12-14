// Creates a throwaway Git repository for a test. Automatic maintenance is off:
// a commit can otherwise start a detached `git maintenance run --auto` that keeps
// writing into `.git` after the test body and races the teardown's `rm`
// (ENOTEMPTY). Callers still own the directory and its removal.
import { execFileSync } from "node:child_process";
// A hook can export GIT_DIR and friends; `git init` would then create the repository there.
import { gitChildEnv } from "../../coordinator/git-env.ts";
import { hostGit as git } from "../../coordinator/host-git.ts";

export type ScratchRepoOptions = {
  // A bare repository, for use as a remote or push target.
  bare?: boolean;
};

// The commit identity every scratch repository is configured with: neutral, never the host's.
const identity = {
  name: "Factory Test",
  email: "factory@example.invalid",
};

// Initializes a repository at `path` on branch `main` and returns `path`.
export function createScratchRepo(
  path: string,
  { bare = false }: ScratchRepoOptions = {},
): string {
  const initArgs = bare
    ? ["init", "-q", "--bare", "-b", "main", path]
    : ["init", "-q", "-b", "main", path];
  // `init` creates `path`, so it runs before there is a directory for `git()`'s cwd.
  execFileSync("git", initArgs, { env: gitChildEnv() });
  const configure: [string, string][] = [
    ["maintenance.auto", "false"],
    ["gc.auto", "0"],
    ["user.name", identity.name],
    ["user.email", identity.email],
  ];
  for (const [key, value] of configure) git(path, "config", key, value);
  return path;
}

// Runs git in `cwd` and returns its trimmed stdout; see coordinator/host-git.ts.
export { git };
