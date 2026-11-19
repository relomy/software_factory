import { randomUUID } from "node:crypto";
import {
  realpathSync,
  readFileSync,
  readdirSync,
  lstatSync,
  existsSync,
} from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import { ensurePrivateDirectory, writePrivate } from "./private-files.mjs";
import { resolveHooksDirectory } from "./hook-gate.mjs";
import { provisionSandboxHooks } from "./sandbox-hooks.mjs";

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
}) {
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
      "Run repositories require a complete non-bare repository root"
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
            git(sourcePath, "show", `${startingCommit}:${path}`)
          ))
    )
  )
    throw new Error("Run repositories do not yet support submodules or LFS");
  ensurePrivateDirectory(directory);
  const repositoryPath = join(realpathSync(directory), "repository");
  if (existsSync(repositoryPath))
    throw new Error(`Refusing existing run storage: ${repositoryPath}`);
  const metadata = {
    version: 1,
    owner: randomUUID(),
    runId,
    taskId,
    repositoryPath,
    sourcePath,
    sourceCommonDirectory: realpathSync(
      resolve(sourcePath, git(sourcePath, "rev-parse", "--git-common-dir"))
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
    JSON.stringify(metadata)
  );
  git(
    repositoryPath,
    "fetch",
    "--no-tags",
    "--no-recurse-submodules",
    sourcePath,
    startingCommit
  );
  git(repositoryPath, "checkout", "--quiet", "--detach", startingCommit);
  git(repositoryPath, "update-ref", taskRef, startingCommit);
  const hooks = resolveHooksDirectory(sourcePath, git);
  if (hooks.configured) {
    if (!hooks.trackedPath)
      throw new Error(
        "Independent runs require repository-relative hooks; storage retained"
      );
    git(repositoryPath, "config", "core.hooksPath", hooks.trackedPath);
  }
  const hookPreparation = await provisionSandboxHooks({
    sourcePath,
    worktreePath: repositoryPath,
    git,
  });
  metadata.hookPreparation = hookPreparation;
  if (hookPreparation.generated === false)
    throw new Error(
      `Independent run hooks cannot be reproduced: ${hooks.trackedPath} was never generated in the source checkout; run \`npm run setup\` in ${sourcePath} (storage retained)`
    );
  if (
    hookPreparation.outcome === "unavailable" ||
    (!hooks.configured && hookPreparation.outcome !== "none")
  )
    throw new Error(
      "Independent run hooks cannot be reproduced; storage retained"
    );
  metadata.status = "initialized";
  await record(metadata);
  return reopenRunRepository(metadata, { git });
}

// `full: false` is the per-phase check: ownership, object-storage independence and head agreement, without the
// whole-repository `git fsck` that initialization and recovery run (the default).
export function reopenRunRepository(
  metadata,
  { git, full = true, retainedRef, restoreTaskRef = false }
) {
  const fail = (reason) => {
    throw new Error(
      `Run repository validation failed at ${metadata.repositoryPath}: ${reason}; storage retained`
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
    return fail(
      error instanceof Error ? error.message.split("\n")[0] : String(error)
    );
  }
}

function verifyRunRepository(
  metadata,
  git,
  fail,
  { full, retainedRef, restoreTaskRef }
) {
  if (metadata.version !== 1 || metadata.status !== "initialized")
    fail("unsupported or incomplete ownership metadata");
  const path = metadata.repositoryPath;
  if (realpathSync(path) !== path) fail("repository location changed");
  const common = realpathSync(
    resolve(path, git(path, "rev-parse", "--git-common-dir"))
  );
  if (common !== join(path, ".git")) fail("common metadata is not run-owned");
  const owner = JSON.parse(
    readFileSync(join(common, "factory-owner.json"), "utf8")
  );
  for (const key of [
    "version",
    "owner",
    "runId",
    "taskId",
    "repositoryPath",
    "sourcePath",
    "sourceCommonDirectory",
    "startingCommit",
    "taskRef",
  ])
    if (owner[key] !== metadata[key]) fail(`ownership mismatch: ${key}`);
  const objects = join(common, "objects");
  if (lstatSync(objects).isSymbolicLink()) fail("linked object storage");
  if (
    existsSync(join(objects, "info", "alternates")) ||
    existsSync(join(objects, "info", "http-alternates"))
  )
    fail("shared object dependencies");
  const inspect = (directory) => {
    for (const name of readdirSync(directory)) {
      const entry = join(directory, name);
      const stat = lstatSync(entry);
      if (stat.isSymbolicLink() || (stat.nlink > 1 && stat.isFile()))
        fail("linked object storage");
      if (stat.isDirectory()) inspect(entry);
    }
  };
  inspect(objects);
  git(path, "cat-file", "-e", `${metadata.startingCommit}^{commit}`);
  git(path, "cat-file", "-e", `${metadata.currentHead}^{commit}`);
  const taskRefExists = hasRef(path, metadata.taskRef, git);
  if (taskRefExists) {
    if (
      git(path, "show-ref", "--verify", "--hash", metadata.taskRef) !==
      metadata.currentHead
    )
      fail("recorded task head differs");
  } else {
    if (
      !/^[a-f0-9]{40}$/u.test(metadata.currentHead) ||
      retainedRef !== `refs/factory/publication/${metadata.currentHead}`
    )
      fail(
        "recorded task ref is absent and the exact retained publication ref is unavailable"
      );
    if (
      git(path, "show-ref", "--verify", "--hash", retainedRef) !==
      metadata.currentHead
    )
      fail("retained publication ref differs");
    // A dangling symbolic ref also looks absent to show-ref. Never replace it.
    if (symbolicRef(path, metadata.taskRef, git))
      fail("recorded task ref is symbolic");
  }
  const agrees = (workspace) =>
    (!taskRefExists &&
      symbolicRef(workspace, "HEAD", git) === metadata.taskRef) ||
    git(workspace, "rev-parse", "HEAD") === metadata.currentHead;
  if (metadata.taskWorkspace) {
    const workspace = realpathSync(metadata.taskWorkspace);
    if (
      !containsPath(path, workspace) ||
      realpathSync(
        resolve(workspace, git(workspace, "rev-parse", "--git-common-dir"))
      ) !== common
    )
      fail("task workspace ownership differs");
    if (!agrees(workspace)) fail("recorded workspace head differs");
  } else if (!agrees(path)) fail("recorded repository head differs");
  if (full) git(path, "fsck", "--full", "--no-dangling");
  if (!taskRefExists && restoreTaskRef)
    git(
      path,
      "update-ref",
      "--no-deref",
      metadata.taskRef,
      metadata.currentHead,
      ""
    );
  return metadata;
}

function hasRef(path, ref, git) {
  try {
    git(path, "show-ref", "--verify", "--quiet", ref);
    return true;
  } catch (error) {
    if (error.status !== 1) throw error;
    return false;
  }
}

function symbolicRef(path, ref, git) {
  try {
    return git(path, "symbolic-ref", "--quiet", "--no-recurse", ref);
  } catch (error) {
    if (error.status !== 1) throw error;
    return undefined;
  }
}

export function containsPath(parent, child) {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith(`..`) && !isAbsolute(path));
}

// Reopens a saved run's repository after an interruption. The task ref may be ahead of the recorded head: the
// model's commit was made but the run's state was not saved. That is accepted only when the actual head descends
// from the recorded one and the workspace sits on it; anything else is an inconsistency, reported and retained.
export function reconcileRunRepository(metadata, { git }) {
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
      actual
    );
  } catch {
    throw new Error(
      `Run repository validation failed at ${metadata.repositoryPath}: task head ${actual} does not descend from the recorded head ${metadata.currentHead}; storage retained`
    );
  }
  return reopenRunRepository({ ...metadata, currentHead: actual }, { git });
}
