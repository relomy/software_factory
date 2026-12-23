// The screenshots of one browser review: a fresh directory the sandbox writes them to, and the host's copy of the
// checked ones into private run evidence. The model, and any code of the head under review, can write anything into
// that directory, so the host follows no link and keeps only small, singly linked PNG files with plain names.
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { errorMessageText } from "../error-output.ts";

export const MAX_SCREENSHOTS = 12;
export const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
// Rejected names are model-controlled text kept in evidence, so both their number and length are bounded.
const MAX_REJECTIONS = 20;
const MAX_NAME_LENGTH = 100;
const MAX_REASON_LENGTH = 500;
// A "before" screenshot (the diff base beside the head) is named `before--...`: it counts toward the cap, last.
export const BEFORE_PREFIX = "before--";
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.png$/u;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export interface Retention {
  retained: { name: string; path: string; bytes: number }[];
  rejected: { name: string; reason: string }[];
}

/**
 * Directly under the runtime directory, which no sandbox can move aside: the host never follows a path that an
 * earlier sandbox of the run could have pointed elsewhere.
 */
export async function createScreenshotDirectory(runtimeDirectory: string) {
  await mkdir(runtimeDirectory, { recursive: true, mode: 0o700 });
  const session = await mkdtemp(
    join(await realpath(runtimeDirectory), "browser-review-"),
  );
  const directory = join(session, "screenshots");
  await mkdir(directory, { mode: 0o700 });
  await chmod(session, 0o700);
  return directory;
}

// The file's bytes, or why it is not kept. Non-blocking, so that a FIFO cannot hold the host.
async function readScreenshot(path: string) {
  const flags =
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(path, flags).catch(() => undefined);
  if (!handle) return { reason: "not a regular file" };
  try {
    const entry = await handle.stat();
    if (!entry.isFile()) return { reason: "not a regular file" };
    if (entry.nlink !== 1) return { reason: "has another hard link" };
    // One byte over the limit shows a file that is too large, or that grew after `stat`.
    const buffer = Buffer.alloc(MAX_SCREENSHOT_BYTES + 1);
    let length = 0;
    let read = -1;
    while (read !== 0 && length < buffer.length) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential reads of one file.
      ({ bytesRead: read } = await handle.read(
        buffer,
        length,
        buffer.length - length,
      ));
      length += read;
    }
    if (length > MAX_SCREENSHOT_BYTES)
      return {
        reason: `larger than ${MAX_SCREENSHOT_BYTES / 1024 / 1024} MB`,
      };
    const contents = buffer.subarray(0, length);
    return contents.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
      ? { contents }
      : { reason: "not a PNG image" };
  } finally {
    await handle.close();
  }
}

// Puts one checked screenshot where it is kept, and says where that is.
type Keep = (name: string, contents: Buffer) => Promise<string>;

/**
 * Copies the checked screenshots of `directory` (as `createScreenshotDirectory` returned it) into `destination`,
 * which is created, owner-only, only when there is one to keep.
 */
export async function retainScreenshots(
  directory: string,
  destination: string,
  // Keeps only the files whose name it accepts.
  only?: (name: string) => boolean,
  // Screenshots already kept for the same set elsewhere: they count toward the cap.
  already = 0,
) {
  return await checkScreenshots(
    directory,
    async (name, contents) => {
      await mkdir(destination, { recursive: true, mode: 0o700 });
      const path = join(destination, name);
      await writeFile(path, contents, { mode: 0o600, flag: "wx" });
      return path;
    },
    only,
    already,
  );
}

/** The names of the screenshots of `directory` that `retainScreenshots` would keep, in the order it keeps them. */
export async function listScreenshots(directory: string) {
  const { retained } = await checkScreenshots(directory, async (name) =>
    join(directory, name),
  );
  return retained.map(({ name }) => name);
}

/** How many screenshots of `directory` `retainScreenshots` would keep; nothing is copied. */
export async function countScreenshots(directory: string) {
  const { retained } = await checkScreenshots(directory, async (name) =>
    join(directory, name),
  );
  return retained.length;
}

async function checkScreenshots(
  directory: string,
  keep: Keep,
  only?: (name: string) => boolean,
  already = 0,
) {
  const result: Retention = { retained: [], rejected: [] };
  const reject = (name: string, reason: string) => {
    if (result.rejected.length < MAX_REJECTIONS)
      result.rejected.push({
        name: name.slice(0, MAX_NAME_LENGTH),
        reason: reason.slice(0, MAX_REASON_LENGTH),
      });
  };
  const own = await Promise.all([lstat(directory), realpath(directory)]).then(
    ([entry, real]) => entry.isDirectory() && real === directory,
    () => false,
  );
  if (!own) {
    reject("screenshots", "not the directory the coordinator created");
    return result;
  }
  try {
    await checkFiles(directory, keep, result, reject, only, already);
  } catch (error) {
    // The sandbox can make its own files unreadable. That costs evidence, never the review's outcome.
    reject("screenshots", `could not be kept: ${errorMessageText(error)}`);
  }
  return result;
}

async function checkFiles(
  directory: string,
  keep: Keep,
  result: Retention,
  reject: (name: string, reason: string) => void,
  only: (name: string) => boolean = () => true,
  already = 0,
) {
  // Past the cap, a "before" gives way to every "after".
  const names = (await readdir(directory))
    .filter(only)
    .toSorted(
      (left, right) =>
        Number(left.startsWith(BEFORE_PREFIX)) -
          Number(right.startsWith(BEFORE_PREFIX)) || (left < right ? -1 : 1),
    );
  for (const name of names) {
    if (!SAFE_NAME.test(name)) {
      reject(name, "not a .png file with a safe name");
      continue;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- The count limit depends on what the earlier files yielded.
    const { contents, reason } = await readScreenshot(join(directory, name));
    if (!contents) {
      reject(name, reason);
      continue;
    }
    if (already + result.retained.length >= MAX_SCREENSHOTS) {
      reject(name, `over the limit of ${MAX_SCREENSHOTS} screenshots`);
      continue;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep the retained list in name order.
    const path = await keep(name, contents);
    result.retained.push({ name, path, bytes: contents.length });
  }
}
