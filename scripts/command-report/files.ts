// How the command report reads the run folders: no symbolic link is followed, every file is opened read-only, and
// text that is not the expected shape reads as absent.
import { constants, type Dirent } from "node:fs";
import { open, readdir } from "node:fs/promises";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const record = (value: unknown) => (isRecord(value) ? value : {});
export const list = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
export const string = (value: unknown) =>
  typeof value === "string" ? value : "";

/** A regular file's text and modification time, or undefined when it cannot be read as one. */
export async function readText(path: string, since: number) {
  let file;
  try {
    file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = await file.stat();
    if (!stat.isFile()) return undefined;
    // A file last written before the first day asked for has nothing from it.
    if (stat.mtimeMs < since) return { text: "", modified: stat.mtimeMs };
    return { text: await file.readFile("utf8"), modified: stat.mtimeMs };
  } catch {
    return undefined;
  } finally {
    await file?.close();
  }
}

export function parsed(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function entries(path: string): Promise<Dirent[]> {
  return (await readdir(path, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}
