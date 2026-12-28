import { randomUUID } from "node:crypto";
import { realpathSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { ensurePrivateDirectory, writePrivate } from "./private-files.ts";
import { resolveHooksDirectory } from "./hook-gate.ts";
import { provisionSandboxHooks } from "./sandbox-hooks.ts";
import {
  verifyRunRepository,
  type RunRepositoryGit,
  type RunRepositoryMetadata,
} from "./run-repository/verification.ts";
import {
  parseRecordedRunRepository,
  type RecordedRunRepository,
} from "./saved-run-validation.ts";

export { discardTaskWorkspace } from "./run-repository/discard-workspace.ts";
export {
  containsPath,
  taskWorktreeRoot,
} from "./run-repository/verification.ts";
export type { RecordedRunRepository, RunRepositoryGit, RunRepositoryMetadata };

// What `initializeRunRepository` is asked to create: the run's storage under `directory`, pinned to `startingCommit`.
export interface RunRepositoryRequest {
  sourcePath: string;
  startingCommit: string;
  runId: string | undefined;
  taskId: string;
  taskRef: string;
  directory: string;
  git: RunRepositoryGit;
  record: (metadata: RunRepositoryMetadata) => unknown;
}

// What `reopenRunRepository` checks beyond the metadata; `full` defaults to true.
export interface ReopenOptions {
  git: RunRepositoryGit;
  full?: boolean;
  retainedRef?: unknown;
  restoreTaskRef?: boolean;
}

// Git is supplied by the host execution boundary. Never inherit local config,
// hooks, credentials, alternates or worktree contents from the caller.
export async function initializeRunRepository({
  sourcePath,
  startingCommit,
  runId,
  taskId,
  taskRef,
  directory,
  git,
  record,
}: RunRepositoryRequest) {
  sourcePath = realpathSync(sourcePath);
  if (!/^[a-f0-9]{40}$/u.test(startingCommit ?? ""))
    throw new Error("Run repository requires an explicit full starting SHA");
  if (
    git(sourcePath, "rev-parse", "--is-bare-repository") !== "false" ||
    realpathSync(git(sourcePath, "rev-parse", "--show-toplevel")) !==
      sourcePath ||
    git(sourcePath, "rev-parse", "--is-shallow-repository") !== "false"
  )
    throw new Error(
      "Run repositories require a complete non-bare repository root",
    );
  git(sourcePath, "cat-file", "-e", `${startingCommit}^{commit}`);
  // NUL-terminated so paths with spaces or non-ASCII characters are not quoted by git and still match.
  const entries = git(sourcePath, "ls-tree", "-rz", startingCommit)
    .split("\0")
    .filter(Boolean)
    .map((entry) => ({
      mode: entry.slice(0, entry.indexOf(" ")),
      path: entry.slice(entry.indexOf("\t") + 1),
    }));
  if (
    entries.some(
      ({ mode, path }) =>
        mode === "160000" ||
        path === ".lfsconfig" ||
        (/(?:^|\/)\.gitattributes$/u.test(path) &&
          /filter=lfs/u.test(
            git(sourcePath, "show", `${startingCommit}:${path}`),
          )),
    )
  )
    throw new Error("Run repositories do not yet support submodules or LFS");
  ensurePrivateDirectory(directory);
  const repositoryPath = join(realpathSync(directory), "repository");
  if (existsSync(repositoryPath))
    throw new Error(`Refusing existing run storage: ${repositoryPath}`);
  const metadata: RunRepositoryMetadata = {
    version: 1,
    owner: randomUUID(),
    runId,
    taskId,
    repositoryPath,
    sourcePath,
    sourceCommonDirectory: realpathSync(
      resolve(sourcePath, git(sourcePath, "rev-parse", "--git-common-dir")),
    ),
    startingCommit,
    taskRef,
    currentHead: startingCommit,
    status: "initializing",
  };
  // Record intent before any Git storage is created. Failures retain partial storage.
  await record(metadata);
  git(directory, "init", "--quiet", repositoryPath);
  writePrivate(
    join(repositoryPath, ".git", "factory-owner.json"),
    JSON.stringify(metadata),
  );
  git(
    repositoryPath,
    "fetch",
    "--no-tags",
    "--no-recurse-submodules",
    sourcePath,
    startingCommit,
  );
  git(repositoryPath, "checkout", "--quiet", "--detach", startingCommit);
  git(repositoryPath, "update-ref", taskRef, startingCommit);
  const hooks = resolveHooksDirectory(sourcePath, git);
  if (hooks.configured) {
    if (!hooks.trackedPath)
      throw new Error(
        "Independent runs require repository-relative hooks; storage retained",
      );
    git(repositoryPath, "config", "core.hooksPath", hooks.trackedPath);
  }
  const hookPreparation: { outcome: string; generated?: boolean } =
    await provisionSandboxHooks({
      sourcePath,
      worktreePath: repositoryPath,
      git,
    });
  metadata.hookPreparation = hookPreparation;
  if (hookPreparation.generated === false)
    throw new Error(
      `Independent run hooks cannot be reproduced: ${hooks.trackedPath} was never generated in the source checkout; run \`npm run setup\` in ${sourcePath} (storage retained)`,
    );
  if (
    hookPreparation.outcome === "unavailable" ||
    (!hooks.configured && hookPreparation.outcome !== "none")
  )
    throw new Error(
      "Independent run hooks cannot be reproduced; storage retained",
    );
  metadata.status = "initialized";
  await record(metadata);
  // The reopen checks the storage and returns a checked copy; this returns the recorded object, with its full type.
  reopenRunRepository(metadata, { git });
  return metadata;
}

// A run repository that is not on disk was removed: `prune --remove-checkouts` removes the checkout of a published run
// more than 5 days after it ended, and nothing else removes one. A run that old has ended, so it cannot be resumed or
// recovered, and a retry starts a new run repository; the message says so rather than naming an I/O error.
function assertCheckoutExists(repositoryPath: string) {
  if (!existsSync(repositoryPath))
    throw new Error(
      `Run repository validation failed at ${repositoryPath}: the checkout no longer exists (\`prune --remove-checkouts\` removes the checkout of a published run more than 5 days after it ended); the run cannot be resumed or recovered from it, and a retry starts a new run repository`,
    );
}

// `full: false` is the per-phase check: ownership, object-storage independence and head agreement, without the
// whole-repository `git fsck` that initialization and recovery run (the default). The metadata comes from a saved
// record, so its path, ref and commit fields are checked first; the result is the checked copy.
export function reopenRunRepository(
  recorded: unknown,
  { git, full = true, retainedRef, restoreTaskRef = false }: ReopenOptions,
): RecordedRunRepository {
  const metadata = parseRecordedRunRepository(recorded);
  // `reason` is `string | undefined` only because the type of `split("\n")[0]` below is; it always has an element.
  const fail = (reason: string | undefined): never => {
    throw new Error(
      `Run repository validation failed at ${metadata.repositoryPath}: ${reason}; storage retained`,
    );
  };
  try {
    return verifyRunRepository(metadata, git, fail, {
      full,
      retainedRef,
      restoreTaskRef,
    });
  } catch (error) {
    // Missing paths and Git failures are reported like any other validation failure, naming the retained storage.
    if (
      error instanceof Error &&
      error.message.startsWith("Run repository validation failed")
    )
      throw error;
    assertCheckoutExists(metadata.repositoryPath);
    return fail(
      error instanceof Error ? error.message.split("\n")[0] : String(error),
    );
  }
}

// Reopens a saved run's repository after an interruption. The task ref may be ahead of the recorded head: the
// model's commit was made but the run's state was not saved. That is accepted only when the actual head descends
// from the recorded one and the workspace sits on it; anything else is an inconsistency, reported and retained.
export function reconcileRunRepository(
  recorded: unknown,
  { git }: { git: RunRepositoryGit },
): RecordedRunRepository {
  const metadata = parseRecordedRunRepository(recorded);
  let actual;
  try {
    actual = git(metadata.repositoryPath, "rev-parse", metadata.taskRef);
  } catch {
    return reopenRunRepository(metadata, { git });
  }
  if (actual === metadata.currentHead)
    return reopenRunRepository(metadata, { git });
  try {
    git(
      metadata.repositoryPath,
      "merge-base",
      "--is-ancestor",
      metadata.currentHead,
      actual,
    );
  } catch {
    throw new Error(
      `Run repository validation failed at ${metadata.repositoryPath}: task head ${actual} does not descend from the recorded head ${metadata.currentHead}; storage retained`,
    );
  }
  return reopenRunRepository({ ...metadata, currentHead: actual }, { git });
}
