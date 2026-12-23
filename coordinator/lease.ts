import { open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { isMissing } from "./missing-file.ts";

export interface Lease {
  path: string;
  token: string;
  cleanupError?: string;
}

// The lease file: the holder, and why exclusion was retained when cleanup could not be confirmed.
interface LeaseRecord {
  taskId: string;
  pid: number;
  token: string;
  acquiredAt: string;
  cleanupError?: string;
}

const DIRECTORY_LEASE = "active-task.lock";
const REPOSITORY_PREFIX = "repo-lease.";
const REPOSITORY_SUFFIX = ".lock";
const REPOSITORY_NAME = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/u;

/** The repository lease file for `owner/name`, in lower case; `+` cannot occur in either part. Null when not that shape. */
export function repositoryLeaseName(
  repository: string | null | undefined,
): string | null {
  const match = REPOSITORY_NAME.exec(repository ?? "");
  if (!match) return null;
  return `${REPOSITORY_PREFIX}${match[1]!.toLowerCase()}+${match[2]!.toLowerCase()}${REPOSITORY_SUFFIX}`;
}

const isLeaseFile = (name: string) =>
  name === DIRECTORY_LEASE ||
  (name.startsWith(REPOSITORY_PREFIX) && name.endsWith(REPOSITORY_SUFFIX));

/** Every lease file in the state directory: the whole-directory lease and each repository lease, with its record. */
export async function listLeases(
  stateDirectory: string,
): Promise<{ path: string; record: LeaseRecord | null }[]> {
  let names: string[];
  try {
    names = await readdir(stateDirectory);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  return Promise.all(
    names
      .filter(isLeaseFile)
      .sort()
      .map(async (name) => {
        const path = join(stateDirectory, name);
        try {
          return {
            path,
            record: JSON.parse(await readFile(path, "utf8")) as LeaseRecord,
          };
        } catch {
          return { path, record: null };
        }
      }),
  );
}

async function describeHolder(path: string) {
  try {
    const current: LeaseRecord = JSON.parse(await readFile(path, "utf8"));
    return `task ${current.taskId}, pid ${current.pid}${current.cleanupError ? `; ${current.cleanupError}` : ""}`;
  } catch {
    return "an unreadable lease";
  }
}

// Today's message; a refusal for the other kind of lease also names the lease file it found.
const held = (owner: string, foundPath?: string, cause?: unknown) =>
  new Error(
    `Another task holds the single-active-task lease (${owner}${foundPath ? `; lease ${basename(foundPath)}` : ""})`,
    { cause },
  );

/**
 * Takes the lease for `repository` (`owner/name`, compared in lower case), or the whole-directory lease when there is
 * none. A run takes its own file first, then looks for the other kind and gives its own up if it finds one, so the
 * two kinds are never both held.
 */
export async function acquireLease(
  stateDirectory: string,
  taskId: string,
  repository?: string | null,
): Promise<Lease> {
  const repositoryFile = repositoryLeaseName(repository);
  const path = join(stateDirectory, repositoryFile ?? DIRECTORY_LEASE);
  const token = randomUUID();
  let handle: FileHandle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST")
      throw held(await describeHolder(path), undefined, error);
    throw error;
  }
  try {
    await handle.writeFile(
      JSON.stringify({
        taskId,
        pid: process.pid,
        token,
        acquiredAt: new Date().toISOString(),
      }),
    );
  } finally {
    await handle.close();
  }
  try {
    const other = (await readdir(stateDirectory)).filter(
      (name) =>
        name !== basename(path) &&
        (repositoryFile ? name === DIRECTORY_LEASE : isLeaseFile(name)),
    )[0];
    if (other) {
      const otherPath = join(stateDirectory, other);
      throw held(await describeHolder(otherPath), otherPath);
    }
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
  return { path, token };
}

export async function releaseLease(lock: Lease, taskId: string) {
  try {
    const owner: LeaseRecord = JSON.parse(await readFile(lock.path, "utf8"));
    if (owner.taskId === taskId && owner.token === lock.token) {
      if (lock.cleanupError) {
        await writeFile(
          lock.path,
          JSON.stringify({ ...owner, cleanupError: lock.cleanupError }),
          { mode: 0o600 },
        );
        return;
      }
      await rm(lock.path);
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}
