// Hook bypass detection, host side, after the model phase.
//
// The coordinator re-runs the target repository's `commit-msg` and `pre-commit` hooks on every commit the
// model produced (`base..head`). A commit a hook rejects now was committed with the hooks skipped or
// disabled (`--no-verify`, `core.hooksPath`, ...), whatever the model said about it. Hooks are looked up
// where git itself looks (`git rev-parse --git-path hooks`), so a repo without hooks has nothing to bypass.
//
// Chosen over scanning the model's rollout for `--no-verify`: the hook re-run observes the outcome rather
// than guessing at the command line, so it also catches `-c core.hooksPath=`, `HUSKY=0`, and edits to the
// hook files, and it needs no knowledge of the rollout format.
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// -> { detected: boolean, evidence: string[] }; one evidence line per rejected commit and hook.
export async function checkCommitHooks({ repositoryPath, base, head }) {
  const hooksDirectory = git(
    repositoryPath,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "hooks"
  );
  const hooks = ["commit-msg", "pre-commit"].filter((name) =>
    isExecutable(join(hooksDirectory, name))
  );
  const evidence = [];
  if (hooks.length === 0) return { detected: false, evidence };
  const commits = git(
    repositoryPath,
    "rev-list",
    "--reverse",
    "--no-merges",
    `${base}..${head}`
  )
    .split("\n")
    .filter(Boolean);
  for (const commit of commits) {
    for (const name of hooks) {
      const rejection = await runHook({
        repositoryPath,
        commit,
        hook: join(hooksDirectory, name),
        name,
      });
      if (rejection !== undefined)
        evidence.push(
          `${commit}: ${name} rejects this commit${rejection ? `: ${rejection}` : ""}`
        );
    }
  }
  return { detected: evidence.length > 0, evidence };
}

// Returns undefined when the hook accepts the commit, otherwise its trimmed output.
async function runHook({ repositoryPath, commit, hook, name }) {
  const scratch = await mkdtemp(join(tmpdir(), "factory-hook-gate-"));
  // A detached checkout of the parent with the commit's tree in the index is what `pre-commit` sees mid-commit.
  const checkout = join(scratch, "checkout");
  try {
    git(repositoryPath, "worktree", "add", "--detach", checkout, `${commit}^`);
    git(checkout, "read-tree", "-u", "--reset", commit);
    const args = [];
    if (name === "commit-msg") {
      const messageFile = join(scratch, "COMMIT_EDITMSG");
      await writeFile(
        messageFile,
        git(repositoryPath, "log", "-1", "--format=%B", commit) + "\n"
      );
      args.push(messageFile);
    }
    const run = spawnSync(hook, args, {
      cwd: checkout,
      env: hookEnvironment(),
      encoding: "utf8",
    });
    if (run.status === 0) return undefined;
    return `${run.stdout ?? ""}${run.stderr ?? ""}${run.error ? run.error.message : ""}`.trim();
  } finally {
    try {
      git(repositoryPath, "worktree", "remove", "--force", checkout);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

// Ambient GIT_DIR / GIT_INDEX_FILE (for example when run inside another hook) would point the hook at the wrong repo.
function hookEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))
  );
}

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    env: hookEnvironment(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
