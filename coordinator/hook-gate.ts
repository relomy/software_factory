// Hook gate, host side, run once over the model's whole range (`startingCommit..head`).
//
// The coordinator re-runs the target repository's `commit-msg` and `pre-commit` hooks on every commit the
// model produced. A commit a hook rejects now was committed with the hooks skipped or disabled
// (`--no-verify`, `core.hooksPath`, `HUSKY=0`, ...), whatever the model said about it.
//
// The hooks come from the run's starting commit, never from the model's commits: `core.hooksPath` is
// resolved from the source repository's config (which the sandbox cannot write), and hook scripts and tracked
// hook config inside the tree (`.githooks/`, `.husky/`, `.pre-commit-config.yaml`, ...) are checked out at
// `base`. A model commit that edits any of those paths is reported in `hookChanges`; the edit does not
// loosen the gate.
//
// A `commit-msg` hook tracked at `base` (`.husky/commit-msg`, `.githooks/commit-msg`) is run through `startTreeHook`,
// in Seatbelt with the target's setup applied, whether or not the source checkout configured hooks. Only a target
// with no tracked `commit-msg` hook falls back to the configured hooks directory. `pre-commit` is replayed from
// the configured directory only.
import {
  execFileSync,
  spawnSync,
  type SpawnSyncReturns,
} from "node:child_process";
import { accessSync, constants } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { errorExcerpt } from "./error-output.ts";
import { gitChildEnv } from "./git-env.ts";
import type { TitleVerdict } from "./invalid-pr-title.ts";
import type { StartTreeHook } from "./start-tree-hook.ts";

// Tracked hook config a hook can read from the working tree. The in-tree `core.hooksPath` directory is added per run.
const HOOK_CONFIG_PATHS = [
  ".githooks",
  ".husky",
  ".pre-commit-config.yaml",
  "lefthook.yml",
  "lefthook.yaml",
  ".lefthook.yml",
  ".lefthook.yaml",
];

// -> { detected: boolean, evidence: string[], hookChanges: { commit, paths[] }[] }
// `evidence` has one line per rejected commit and hook; `hookChanges` lists commits that touch hook files or config.
export async function checkCommitHooks({
  repositoryPath,
  base,
  head,
  startTreeHook,
}: {
  repositoryPath: string;
  base: string;
  head: string;
  startTreeHook?: StartTreeHook;
}) {
  return withStartTree(
    { repositoryPath, base, checkout: "when-tracked" },
    async ({ hooksDirectory, trackedPath }) => {
      const configPaths = trackedPath
        ? [...HOOK_CONFIG_PATHS, trackedPath]
        : HOOK_CONFIG_PATHS;
      const commits = git(
        repositoryPath,
        "rev-list",
        "--reverse",
        "--no-merges",
        `${base}..${head}`,
      )
        .split("\n")
        .filter(Boolean);
      const hookChanges: { commit: string; paths: string[] }[] = [];
      for (const commit of commits) {
        const paths = git(
          repositoryPath,
          "diff-tree",
          "--root",
          "--no-commit-id",
          "--name-only",
          "-r",
          commit,
        )
          .split("\n")
          .filter((path) =>
            configPaths.some((p) => path === p || path.startsWith(`${p}/`)),
          );
        if (paths.length > 0) hookChanges.push({ commit, paths });
      }
      const hooks = ["commit-msg", "pre-commit"].filter((name) =>
        isExecutable(join(hooksDirectory, name)),
      );
      const evidence: string[] = [];
      for (const commit of commits) {
        // The tracked `commit-msg` hook at `base`, in Seatbelt, takes the place of a host-configured one.
        // oxlint-disable-next-line eslint/no-await-in-loop -- Replay hooks in commit order against the same checkout.
        const trackedVerdict = await startTreeHook?.checkMessage(
          git(repositoryPath, "log", "-1", "--format=%B", commit),
        );
        if (trackedVerdict?.outcome === "rejected")
          evidence.push(
            `${commit}: commit-msg rejects this commit${trackedVerdict.output ? `: ${trackedVerdict.output}` : ""}`,
          );
        for (const name of hooks) {
          if (
            name === "commit-msg" &&
            trackedVerdict &&
            trackedVerdict.outcome !== "not-checked"
          )
            continue;
          // oxlint-disable-next-line eslint/no-await-in-loop -- Replay hooks in commit order against the same checkout.
          const rejection = await runHook({
            repositoryPath,
            base,
            commit,
            hook: join(hooksDirectory, name),
            name,
            configPaths,
          });
          if (rejection !== undefined)
            evidence.push(
              `${commit}: ${name} rejects this commit${rejection ? `: ${rejection}` : ""}`,
            );
        }
      }
      return { detected: evidence.length > 0, evidence, hookChanges };
    },
  );
}

// Runs the target's `commit-msg` hook, as of `base` (the tracked one through `startTreeHook`, else the configured
// one), against `message` written to a temporary file. The verdict is
// `passed` when the hook accepts it, `not-checked` when the target has none, otherwise `rejected` with the hook's
// trimmed output, bounded by `errorExcerpt` (empty when the hook says nothing). A hook
// that could not run (spawn error) or was killed by a signal is not a rejection of the title: it
// throws, so the run ends as an ordinary failure. The pull request title uses this before the draft is opened: the
// squash merge makes the title the commit on the default branch.
export async function checkCommitMessage({
  repositoryPath,
  base,
  message,
  startTreeHook,
}: {
  repositoryPath: string;
  base: string;
  message: string;
  startTreeHook?: StartTreeHook;
}): Promise<TitleVerdict> {
  const trackedVerdict = await startTreeHook?.checkMessage(message);
  if (trackedVerdict && trackedVerdict.outcome !== "not-checked")
    return trackedVerdict;
  return withStartTree(
    { repositoryPath, base, checkout: "always" },
    async ({ scratch, startTree, hooksDirectory }) => {
      const hook = join(hooksDirectory, "commit-msg");
      if (!isExecutable(hook)) return { outcome: "not-checked" };
      const messageFile = join(scratch, "COMMIT_EDITMSG");
      await writeFile(messageFile, `${message}\n`);
      const run = spawnSync(hook, [messageFile], {
        cwd: startTree,
        env: hookEnvironment(),
        encoding: "utf8",
      });
      assertHookRan(run, "commit-msg");
      if (run.status === 0) return { outcome: "passed" };
      return {
        outcome: "rejected",
        output: errorExcerpt(`${run.stdout ?? ""}${run.stderr ?? ""}`.trim()),
      };
    },
  );
}

// A hook that could not start or was killed by a signal says nothing about the commit or title: throw, naming the hook.
// A `#!/usr/bin/env <interpreter>` hook whose interpreter is missing does start: `env` itself exits 127 saying so.
// Only that message counts, so a hook that exits 127 for its own reasons is still a rejection.
function assertHookRan(run: SpawnSyncReturns<string>, name: string) {
  if (run.error)
    throw new Error(`The ${name} hook could not run: ${run.error.message}`);
  const envFailure =
    run.status === 127
      ? /^env: .*No such file or directory$/mu.exec(run.stderr ?? "")?.[0]
      : undefined;
  if (envFailure)
    throw new Error(`The ${name} hook could not run: ${envFailure}`);
  if (run.status === null)
    throw new Error(
      `The ${name} hook was killed by ${run.signal ?? "a signal"}`,
    );
}

// A scratch directory with the hooks directory resolved as of `base`. A hooks directory inside the working tree is
// read from a detached checkout of `base` (`startTree`); `checkout: "always"` makes the checkout even when the hooks
// live outside the tree, for a hook that runs with the tree as its working directory. The checkout and scratch
// directory are removed when `body` settles.
async function withStartTree<T>(
  {
    repositoryPath,
    base,
    checkout,
  }: {
    repositoryPath: string;
    base: string;
    checkout: "always" | "when-tracked";
  },
  body: (tree: {
    scratch: string;
    startTree: string;
    hooksDirectory: string;
    trackedPath?: string;
  }) => Promise<T>,
): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), "factory-hook-gate-"));
  const startTree = join(scratch, "start");
  let startTreeAdded = false;
  try {
    const { directory, trackedPath } = resolveHooksDirectory(repositoryPath);
    let hooksDirectory = directory;
    if (trackedPath || checkout === "always") {
      git(repositoryPath, "worktree", "add", "--detach", startTree, base);
      startTreeAdded = true;
      if (trackedPath) hooksDirectory = join(startTree, trackedPath);
    }
    return await body({ scratch, startTree, hooksDirectory, trackedPath });
  } finally {
    try {
      if (startTreeAdded)
        git(repositoryPath, "worktree", "remove", "--force", startTree);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

// `core.hooksPath` from the source repository's config, else git's default hooks directory. `configured` says which.
// `trackedPath` is the repo-relative path when a configured directory lives inside the working tree (so it must be
// read from the starting commit). `run` is the git runner, `(cwd, ...args) => trimmed stdout`.
export function resolveHooksDirectory(
  repositoryPath: string,
  run: (cwd: string, ...args: string[]) => string = git,
): { configured: boolean; directory: string; trackedPath?: string } {
  const topLevel = run(repositoryPath, "rev-parse", "--show-toplevel");
  let configured: string | undefined;
  try {
    configured = run(
      repositoryPath,
      "config",
      "--path",
      "--get",
      "core.hooksPath",
    );
  } catch {
    configured = undefined;
  }
  if (!configured)
    return {
      configured: false,
      directory: run(
        repositoryPath,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "hooks",
      ),
    };
  const directory = isAbsolute(configured)
    ? configured
    : resolve(topLevel, configured);
  const inTree = relative(topLevel, directory);
  if (inTree === "" || inTree.startsWith("..") || isAbsolute(inTree))
    return { configured: true, directory };
  return { configured: true, directory, trackedPath: inTree };
}

// Returns undefined when the hook accepts the commit, otherwise its trimmed output.
async function runHook({
  repositoryPath,
  base,
  commit,
  hook,
  name,
  configPaths,
}: {
  repositoryPath: string;
  base: string;
  commit: string;
  hook: string;
  name: string;
  configPaths: string[];
}) {
  const scratch = await mkdtemp(join(tmpdir(), "factory-hook-gate-"));
  // A detached checkout of the parent with the commit's tree in the index is what `pre-commit` sees mid-commit.
  const checkout = join(scratch, "checkout");
  try {
    git(repositoryPath, "worktree", "add", "--detach", checkout, `${commit}^`);
    git(checkout, "read-tree", "-u", "--reset", commit);
    // Hook config the hook reads from the tree is the starting commit's, not the model's.
    for (const path of configPaths) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Replay hooks in commit order against the same checkout.
      await rm(join(checkout, path), { recursive: true, force: true });
      if (existsAt(checkout, base, path))
        git(checkout, "checkout", base, "--", path);
      else
        git(
          checkout,
          "rm",
          "-r",
          "-q",
          "--cached",
          "--ignore-unmatch",
          "--",
          path,
        );
    }
    const args: string[] = [];
    if (name === "commit-msg") {
      const messageFile = join(scratch, "COMMIT_EDITMSG");
      await writeFile(
        messageFile,
        git(repositoryPath, "log", "-1", "--format=%B", commit) + "\n",
      );
      args.push(messageFile);
    }
    const run = spawnSync(hook, args, {
      cwd: checkout,
      env: hookEnvironment(),
      encoding: "utf8",
    });
    assertHookRan(run, name);
    if (run.status === 0) return undefined;
    return `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();
  } finally {
    try {
      git(repositoryPath, "worktree", "remove", "--force", checkout);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

function existsAt(cwd: string, commit: string, path: string) {
  try {
    git(cwd, "cat-file", "-e", `${commit}:${path}`);
    return true;
  } catch {
    return false;
  }
}

// Ambient GIT_DIR / GIT_INDEX_FILE (for example when run inside another hook) would point the hook at the wrong repo.
function hookEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("GIT_") && !key.startsWith("LANGFUSE_"),
    ),
  );
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    env: gitChildEnv(hookEnvironment()),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function isExecutable(path: string) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
