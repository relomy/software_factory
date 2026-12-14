import { open, readFile, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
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

export async function acquireLease(
  stateDirectory: string,
  taskId: string,
): Promise<Lease> {
  const path = join(stateDirectory, "active-task.lock");
  const token = randomUUID();
  let handle: FileHandle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
      let owner = "unknown owner";
      try {
        const current: LeaseRecord = JSON.parse(await readFile(path, "utf8"));
        owner = `task ${current.taskId}, pid ${current.pid}${current.cleanupError ? `; ${current.cleanupError}` : ""}`;
      } catch {
        owner = "an unreadable lease";
      }
      throw new Error(
        `Another task holds the single-active-task lease (${owner})`,
        { cause: error },
      );
    }
    throw error;
  }
  await handle.writeFile(
    JSON.stringify({
      taskId,
      pid: process.pid,
      token,
      acquiredAt: new Date().toISOString(),
    }),
  );
  await handle.close();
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
