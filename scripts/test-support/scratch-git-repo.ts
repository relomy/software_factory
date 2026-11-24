// Creates a throwaway Git repository for a test. Automatic maintenance is off:
// a commit can otherwise start a detached `git maintenance run --auto` that keeps
// writing into `.git` after the test body and races the teardown's `rm`
// (ENOTEMPTY). Callers still own the directory and its removal.
import { execFileSync } from "node:child_process";
// A hook can export GIT_DIR and friends; `git init` would then create the repository there.
import { gitChildEnv } from "../../coordinator/git-env.mjs";

export type ScratchRepoIdentity = { name: string; email: string };

export type ScratchRepoOptions = {
  // A bare repository, for use as a remote or push target.
  bare?: boolean;
  // Commit author and committer; a neutral test identity when omitted.
  identity?: ScratchRepoIdentity;
};

// The identity most fixtures configured by hand; a neutral one, never the host's.
const defaultIdentity: ScratchRepoIdentity = {
  name: "Factory Test",
  email: "factory@example.invalid",
};

// Initializes a repository at `path` on branch `main` and returns `path`.
export function createScratchRepo(
  path: string,
  { bare = false, identity = defaultIdentity }: ScratchRepoOptions = {}
): string {
  const initArgs = bare
    ? ["init", "-q", "--bare", "-b", "main", path]
    : ["init", "-q", "-b", "main", path];
  const env = gitChildEnv();
  execFileSync("git", initArgs, { env });
  const configure: [string, string][] = [
    ["maintenance.auto", "false"],
    ["gc.auto", "0"],
    ["user.name", identity.name],
    ["user.email", identity.email],
  ];
  for (const [key, value] of configure) {
    execFileSync("git", ["-C", path, "config", key, value], { env });
  }
  return path;
}
