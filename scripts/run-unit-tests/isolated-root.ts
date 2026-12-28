// Where a unit run's isolated root lives, and removal of the roots that dead
// runs left there.
import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, sep } from "node:path";
import { errorMessageText } from "../../coordinator/error-output.ts";
import { RUN_MARKER_ENV } from "./process-cleanup.ts";

// Fixtures put their repositories under TMPDIR and their writer App keys under HOME.
// The writer key guard rejects /tmp and /var/tmp (coordinator/writer-session.ts),
// and the checks sandbox mounts /tmp writable, which it refuses to overlap with a
// source repository. macOS tmpdir() is a per-user /var/folders path, so the root can
// live there. Linux tmpdir() is /tmp, so the root has to live in the account's real
// home directory instead.
// The parent is always a real path, so every run names its root, and the
// FACTORY_UNIT_RUN_ROOT marker the startup sweep looks for, the same way
// whatever spelling of TMPDIR (a symlink, /var against /private/var) it started with.
export function isolatedRootParent() {
  const temporaryRoot = realpathSync(tmpdir());
  const rejected = ["/tmp", "/var/tmp"].map((path) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  });
  return rejected.some(
    (path) => temporaryRoot === path || temporaryRoot.startsWith(path + sep),
  )
    ? realpathSync(userInfo().homedir)
    : temporaryRoot;
}

export const ROOT_PREFIX = "factory-unit-tests-";
const MIN_DEAD_ROOT_AGE_MS = 3_600_000;

// A directory (not a symlink) owned by this user whose last change is older
// than minAge. A path that cannot be read is not old.
function isOldOwnedRoot(
  path: string,
  uid: number | undefined,
  now: number,
  minAge: number,
) {
  try {
    const stat = lstatSync(path);
    return (
      stat.isDirectory() &&
      (uid === undefined || stat.uid === uid) &&
      now - stat.mtimeMs > minAge
    );
  } catch {
    return false;
  }
}

// Removes the roots an earlier run left behind (SIGKILL, a crash, a reboot).
// Concurrent runs are normal, so a root is dead only when it is ours, older
// than an hour and than the suite timeout, and no live process names it.
// Nothing here changes the suite's result.
export function removeDeadRoots(
  parent: string,
  {
    suiteTimeoutMs,
    listEnvironmentTable,
  }: { suiteTimeoutMs: number; listEnvironmentTable: () => string },
) {
  try {
    const now = Date.now();
    const names = readdirSync(parent).filter((name) =>
      name.startsWith(ROOT_PREFIX),
    );
    if (names.length === 0) return;
    const minAge = Math.max(MIN_DEAD_ROOT_AGE_MS, suiteTimeoutMs);
    const uid = process.getuid?.();
    const old = names
      .map((name) => join(parent, name))
      .filter((path) => isOldOwnedRoot(path, uid, now, minAge));
    if (old.length === 0) return;
    let table;
    try {
      table = listEnvironmentTable();
    } catch (error) {
      console.error(
        `Unit suite stale root cleanup skipped: ${errorMessageText(error).trim().split("\n")[0]}`,
      );
      return;
    }
    for (const path of old) {
      if (table.includes(`${RUN_MARKER_ENV}=${path}`)) continue;
      try {
        rmSync(path, { recursive: true, force: true });
      } catch (error) {
        console.error(
          `Unit suite stale root ${path} not removed: ${errorMessageText(error)}`,
        );
      }
    }
  } catch (error) {
    console.error(
      `Unit suite stale root cleanup failed: ${errorMessageText(error)}`,
    );
  }
}
