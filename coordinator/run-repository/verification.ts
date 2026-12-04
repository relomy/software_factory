// The checks `reopenRunRepository` runs over a run repository's recorded metadata: ownership, object-storage
// independence and head agreement, and the whole-repository `git fsck` when `full`.
import {
  realpathSync,
  readFileSync,
  readdirSync,
  lstatSync,
  existsSync,
} from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import { ShapeError, fields, text, type Fields } from "../shape-parsers.ts";

// Runs git in `cwd` and returns its trimmed stdout; a non-zero exit throws.
export type RunRepositoryGit = (cwd: string, ...args: string[]) => string;

// A type alias, not an interface, so a caller's `record` may read it as a `Record<string, unknown>`.
export type RunRepositoryMetadata = {
  version: number;
  owner: string;
  runId: string | undefined;
  taskId: string;
  repositoryPath: string;
  sourcePath: string;
  sourceCommonDirectory: string;
  startingCommit: string;
  taskRef: string;
  currentHead: string;
  status: string;
  hookPreparation?: unknown;
  taskWorkspace?: string;
};

// Recorded metadata as `reopenRunRepository` reads it: the fields it uses as paths, refs and commits are strings, and
// every other field is compared with the ownership file as it is.
export type RecordedRunRepository = Fields & {
  repositoryPath: string;
  startingCommit: string;
  currentHead: string;
  taskRef: string;
  taskWorkspace?: string;
};

// Refuses recorded metadata whose path, ref or commit fields are not strings, naming the field.
export function assertRecordedRunRepository(
  value: unknown
): asserts value is RecordedRunRepository {
  try {
    const record = fields(value, "runRepository");
    for (const key of [
      "repositoryPath",
      "startingCommit",
      "currentHead",
      "taskRef",
    ] as const)
      text(record[key], `runRepository.${key}`);
    if (record.taskWorkspace !== undefined)
      text(record.taskWorkspace, "runRepository.taskWorkspace");
  } catch (error) {
    if (!(error instanceof ShapeError)) throw error;
    throw new Error(
      `Run repository metadata is not valid: ${error.message}; storage retained`,
      { cause: error }
    );
  }
}

export interface VerificationOptions {
  full: boolean;
  retainedRef: unknown;
  restoreTaskRef: boolean;
}

export function verifyRunRepository(
  metadata: RecordedRunRepository,
  git: RunRepositoryGit,
  fail: (reason: string) => never,
  { full, retainedRef, restoreTaskRef }: VerificationOptions
) {
  if (metadata.version !== 1 || metadata.status !== "initialized")
    fail("unsupported or incomplete ownership metadata");
  const path = metadata.repositoryPath;
  if (realpathSync(path) !== path) fail("repository location changed");
  const common = realpathSync(
    resolve(path, git(path, "rev-parse", "--git-common-dir"))
  );
  if (common !== join(path, ".git")) fail("common metadata is not run-owned");
  const owner = fields(
    JSON.parse(readFileSync(join(common, "factory-owner.json"), "utf8")),
    "factory-owner.json"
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
  ] as const)
    if (owner[key] !== metadata[key]) fail(`ownership mismatch: ${key}`);
  const objects = join(common, "objects");
  if (lstatSync(objects).isSymbolicLink()) fail("linked object storage");
  if (
    existsSync(join(objects, "info", "alternates")) ||
    existsSync(join(objects, "info", "http-alternates"))
  )
    fail("shared object dependencies");
  const inspect = (directory: string) => {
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
  const agrees = (workspace: string) =>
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

function hasRef(path: string, ref: string, git: RunRepositoryGit) {
  try {
    git(path, "show-ref", "--verify", "--quiet", ref);
    return true;
  } catch (error) {
    if (exitStatus(error) !== 1) throw error;
    return false;
  }
}

function symbolicRef(path: string, ref: string, git: RunRepositoryGit) {
  try {
    return git(path, "symbolic-ref", "--quiet", "--no-recurse", ref);
  } catch (error) {
    if (exitStatus(error) !== 1) throw error;
    return undefined;
  }
}

// The exit status a failed git call carries, or `undefined` for any other error.
function exitStatus(error: unknown) {
  return typeof error === "object" && error !== null && "status" in error
    ? error.status
    : undefined;
}

export function containsPath(parent: string, child: string) {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith(`..`) && !isAbsolute(path));
}
