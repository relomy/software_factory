// Throwaway checkout of the base ref, with its dependencies, for the test
// inventory proof. Nothing is left behind: the worktree, its registration and
// its temporary directory are removed on success, failure and SIGINT/SIGTERM.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Ambient repository variables (for example from a git hook) would point git at
// the wrong repository.
const REPOSITORY_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
];

// Each install is decided separately by its own lockfile.
const INSTALL_DIRS = [".", "coordinator"];

export function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of REPOSITORY_ENV_VARS) delete env[name];
  Object.assign(env, extra);
  // Inside `node --test` this would make a nested run behave as a subtest.
  delete env.NODE_TEST_CONTEXT;
  return env;
}

export function git(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = {}
): string {
  return execFileSync("git", args, {
    cwd,
    env: cleanEnv(env),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function withBaseWorktree<T>(
  repo: string,
  baseRef: string,
  use: (baseRoot: string) => T
): T {
  const commit = git(repo, [
    "rev-parse",
    "--verify",
    `${baseRef}^{commit}`,
  ]).trim();
  const scratch = mkdtempSync(join(tmpdir(), "test-inventory-"));
  const baseRoot = join(scratch, "base");
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    attempt(() => git(repo, ["worktree", "remove", "--force", baseRoot]));
    attempt(() => rmSync(scratch, { recursive: true, force: true }));
    attempt(() => git(repo, ["worktree", "prune"]));
  };
  const onSignal = (signal: NodeJS.Signals) => {
    cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    git(repo, ["worktree", "add", "--detach", baseRoot, commit]);
    for (const dir of INSTALL_DIRS)
      provideDependencies(repo, commit, baseRoot, dir);
    return use(baseRoot);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    cleanup();
  }
}

// Same lockfile at base and head: share the caller's install. Different: the
// base needs its own, installed from the base lockfile.
function provideDependencies(
  repo: string,
  commit: string,
  baseRoot: string,
  dir: string
): void {
  const baseLock = lockAtBase(repo, commit, dir);
  if (baseLock === undefined) return;
  const headLockPath = join(repo, dir, "package-lock.json");
  const headLock = existsSync(headLockPath)
    ? readFileSync(headLockPath, "utf8")
    : undefined;
  if (baseLock === headLock) {
    const modules = join(repo, dir, "node_modules");
    if (existsSync(modules))
      symlinkSync(modules, join(baseRoot, dir, "node_modules"));
    return;
  }
  // Scripts stay off: husky's `prepare` would write hooksPath into the shared git config.
  execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: join(baseRoot, dir),
    env: cleanEnv(),
    stdio: ["ignore", "ignore", "pipe"],
  });
}

function lockAtBase(
  repo: string,
  commit: string,
  dir: string
): string | undefined {
  const path = dir === "." ? "package-lock.json" : `${dir}/package-lock.json`;
  try {
    return git(repo, ["show", `${commit}:${path}`]);
  } catch {
    return undefined;
  }
}

function attempt(action: () => unknown): void {
  try {
    action();
  } catch {
    // Cleanup is best effort; the next step still runs.
  }
}
