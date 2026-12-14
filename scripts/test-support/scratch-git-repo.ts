// Creates a throwaway Git repository for a test. Automatic maintenance is off:
// a commit can otherwise start a detached `git maintenance run --auto` that keeps
// writing into `.git` after the test body and races the teardown's `rm`
// (ENOTEMPTY). Callers still own the directory and its removal.
import { execFileSync } from "node:child_process";
import { constants, cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// One initialized repository per kind, built once per process by the real `git init` and
// `git config` calls, then copied for each caller. Neither carries an absolute path:
// `git init` records none in a plain or bare repository's config. The templates live under the
// run's TMPDIR (never /tmp; see docs/TESTING.md) and go away when the process exits.
let templateRoot: string | undefined;
const templates = new Map<boolean, string>();

function buildRepo(path: string, bare: boolean): void {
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
}

function template(bare: boolean): string {
  const existing = templates.get(bare);
  if (existing !== undefined) return existing;
  if (templateRoot === undefined) {
    const root = mkdtempSync(join(tmpdir(), "scratch-git-template-"));
    templateRoot = root;
    process.once("exit", () => rmSync(root, { recursive: true, force: true }));
  }
  const path = join(templateRoot, bare ? "bare" : "work");
  buildRepo(path, bare);
  templates.set(bare, path);
  return path;
}

// Initializes a repository at `path` on branch `main` and returns `path`.
export function createScratchRepo(
  path: string,
  { bare = false }: ScratchRepoOptions = {},
): string {
  cpSync(template(bare), path, {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
  });
  return path;
}

// Runs git in `cwd` and returns its trimmed stdout; see coordinator/host-git.ts.
export { git };
