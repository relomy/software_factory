import { open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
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
  acquiredAt?: string;
  cleanupError?: string;
}

// Writers: `acquireOnce` writes `{ taskId, pid, token, acquiredAt }` below, and `releaseLease` rewrites the file with `cleanupError`.
const isLeaseRecord = (value: unknown): value is LeaseRecord =>
  typeof value === "object" &&
  value !== null &&
  "taskId" in value &&
  typeof value.taskId === "string" &&
  "pid" in value &&
  typeof value.pid === "number" &&
  "token" in value &&
  typeof value.token === "string" &&
  (!("cleanupError" in value) ||
    value.cleanupError === undefined ||
    typeof value.cleanupError === "string");

// A lease file's record, or undefined when its JSON is not a lease record. Invalid JSON throws.
function parseLeaseRecord(text: string): LeaseRecord | undefined {
  const parsed: unknown = JSON.parse(text);
  return isLeaseRecord(parsed) ? parsed : undefined;
}

const DIRECTORY_LEASE = "active-task.lock";
const REPOSITORY_PREFIX = "repo-lease.";
const REPOSITORY_SUFFIX = ".lock";
// How long a whole-directory run waits for a repository lease that a racing run is giving up, and how often it looks.
const SETTLE_MS = 50;
const SETTLE_POLL_MS = 5;
const REPOSITORY_NAME = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/u;

/**
 * The repository lease file for `owner/name`, in lower case; `+` cannot occur in either part. Null when there is no
 * repository. A repository that is not `owner/name` throws: it is never widened to the whole-directory lease.
 */
function repositoryLeaseName(
  repository: string | null | undefined,
): string | null {
  if (!repository) return null;
  const match = REPOSITORY_NAME.exec(repository);
  if (!match)
    throw new Error(
      `Invalid repository for a lease: expected owner/name, got ${JSON.stringify(repository)}`,
    );
  return `${REPOSITORY_PREFIX}${match[1]!.toLowerCase()}+${match[2]!.toLowerCase()}${REPOSITORY_SUFFIX}`;
}

/**
 * Whether a lease file can hold up a run for `repository`: the whole-directory lease holds up every run, a repository
 * lease only that repository's. A run whose repository is not known is held up by every lease.
 */
export function leaseCovers(
  path: string,
  repository: string | null | undefined,
): boolean {
  const file = basename(path);
  if (!file.startsWith(REPOSITORY_PREFIX) || !repository) return true;
  try {
    return repositoryLeaseName(repository) === file;
  } catch {
    return true;
  }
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

const UNREADABLE = "an unreadable lease";

async function describeHolder(path: string) {
  try {
    const current = parseLeaseRecord(await readFile(path, "utf8"));
    if (!current) return unreadableHolder(false);
    return {
      text: `task ${current.taskId}, pid ${current.pid}${current.cleanupError ? `; ${current.cleanupError}` : ""}`,
      taskId: current.taskId,
      retained: Boolean(current.cleanupError),
      released: false,
    };
  } catch (error) {
    // A file gone since it was found (its holder released it) is not an unreadable one: the lease is free.
    return unreadableHolder(isMissing(error));
  }
}

function unreadableHolder(released: boolean) {
  return {
    text: UNREADABLE,
    taskId: undefined,
    retained: false,
    released,
  };
}

/** The refusal of a lease another task holds: who holds it, and whether it was retained for an unconfirmed cleanup. */
export class LeaseHeldError extends Error {
  readonly holder: string | undefined;
  /** A lease kept with a `cleanupError` is never released by its holder, so waiting for it is futile. */
  readonly retained: boolean;
  /** The lease file could not be read: it may be a moment from its content being written, or may be damaged. */
  readonly unreadable: boolean;
  /** The lease file was gone by the time it was read: its holder released it, so the lease can be taken again. */
  readonly released: boolean;
  constructor(
    holder: Awaited<ReturnType<typeof describeHolder>>,
    foundPath: string,
    cause?: unknown,
  ) {
    super(
      `Another task holds the single-active-task lease (${holder.text}; lease ${basename(foundPath)})${holder.text === UNREADABLE ? "; it cannot be read, so check that nothing holds it, then remove it by hand" : ""}`,
      { cause },
    );
    this.holder = holder.taskId;
    this.retained = holder.retained;
    this.unreadable = holder.text === UNREADABLE;
    this.released = holder.released;
  }
}

/**
 * How long to wait for a lease that is held, and how often to look. `holder` limits the wait to a lease held by that
 * task id; without it any holder is waited for. A lease retained with a `cleanupError` is never waited for. `signal`
 * ends the wait when it aborts (a run stopped by SIGINT, SIGTERM or its deadline), with its reason; the wait counts
 * against the caller's overall deadline. Every wait names it: a caller with no signal handlers installed while it
 * waits writes `undefined`, and a signal then ends the process as usual.
 */
export interface LeaseWait {
  limitMs: number;
  pollMs: number;
  holder?: string;
  signal: AbortSignal | undefined;
}

/** How often, and how many times, a lease file that was gone when it was read is looked for again at once. */
const RELEASED_RETRY_MS = 10;
const RELEASED_RETRIES = 20;

async function sleep(ms: number, signal: AbortSignal | undefined) {
  try {
    await delay(ms, undefined, signal ? { signal } : undefined);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw error;
  }
}

/** How long a wait for one holder's lease looks again at a lease file it cannot read, which may be mid-write. */
const UNREADABLE_GRACE_MS = 1000;

/** The task id `prune` takes the whole-directory lease under. */
export const PRUNE_LEASE_OWNER = "prune";

/** How often a wait looks again for a lease that is held. */
export const LEASE_POLL_MS = 1000;

/**
 * What a run waits for `prune`'s lease: it ends within minutes, and a run that starts meanwhile proceeds after it. The
 * caller adds its `signal`.
 */
export const WAIT_FOR_PRUNE: Omit<LeaseWait, "signal"> = {
  limitMs: 10 * 60 * 1000,
  pollMs: LEASE_POLL_MS,
  holder: PRUNE_LEASE_OWNER,
};

const NO_WAIT: LeaseWait = {
  limitMs: 0,
  pollMs: LEASE_POLL_MS,
  signal: undefined,
};

/**
 * Takes the lease for `repository` (`owner/name`, compared in lower case), or the whole-directory lease when there is
 * none. A run takes its own file first, then looks for the other kind and gives its own up if it finds one, so the
 * two kinds are never both held. When both race, the whole-directory run wins: it waits out the repository run, which
 * gives its file up at once. A lease that is held is refused at once with a `LeaseHeldError`, unless `wait` asks for a
 * wait; past its bound the refusal is the same.
 */
export async function acquireLease(
  stateDirectory: string,
  taskId: string,
  repository?: string | null,
  wait: LeaseWait = NO_WAIT,
): Promise<Lease> {
  let waited = 0;
  let releasedRetries = 0;
  for (;;) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each attempt follows the wait before it.
      return await acquireOnce(stateDirectory, taskId, repository);
    } catch (error) {
      // A holder that released the lease between its file being found and read left nothing to wait for: look again
      // at once, whatever has been waited so far.
      if (
        error instanceof LeaseHeldError &&
        error.released &&
        releasedRetries++ < RELEASED_RETRIES
      ) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Look again only after the pause.
        await sleep(RELEASED_RETRY_MS, wait.signal);
        continue;
      }
      // A lease file is created empty and written a moment later, so one that cannot be read is looked at again for a
      // short grace; a lease that stays unreadable is damaged and is refused as before.
      const mayBeMidWrite =
        error instanceof LeaseHeldError &&
        error.unreadable &&
        waited + wait.pollMs <= UNREADABLE_GRACE_MS;
      if (
        !(error instanceof LeaseHeldError) ||
        error.retained ||
        (wait.holder !== undefined &&
          error.holder !== wait.holder &&
          !mayBeMidWrite) ||
        waited + wait.pollMs > wait.limitMs
      )
        throw error;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- Look again only after the wait.
    await sleep(wait.pollMs, wait.signal);
    waited += wait.pollMs;
  }
}

async function acquireOnce(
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
      throw new LeaseHeldError(await describeHolder(path), path, error);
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
    const findOther = async () =>
      (await readdir(stateDirectory)).find(
        (name) =>
          name !== basename(path) &&
          (repositoryFile ? name === DIRECTORY_LEASE : isLeaseFile(name)),
      );
    let other = await findOther();
    // The two sides can each find the other's file at once. The whole-directory lease has priority: a repository run
    // that finds it gives its own file up at once, and a whole-directory run that finds a repository lease waits
    // briefly for it to go, since a run that raced it is giving it up. A lease that is really held stays, and refuses.
    if (!repositoryFile)
      for (
        let waited = 0;
        other && waited < SETTLE_MS;
        waited += SETTLE_POLL_MS
      ) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each look follows the wait before it.
        await delay(SETTLE_POLL_MS);
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each look follows the wait before it.
        other = await findOther();
      }
    if (other) {
      const otherPath = join(stateDirectory, other);
      throw new LeaseHeldError(await describeHolder(otherPath), otherPath);
    }
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
  return { path, token };
}

export async function releaseLease(lock: Lease, taskId: string) {
  try {
    const owner = parseLeaseRecord(await readFile(lock.path, "utf8"));
    if (owner?.taskId === taskId && owner.token === lock.token) {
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
