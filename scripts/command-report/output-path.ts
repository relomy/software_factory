// Whether writing a file would write inside a directory, by the directory the file would land in rather than by its
// spelling: a symbolic link, a different case on a case-insensitive disk and a name that starts with `..` all count.
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** A symbolic link as the file itself counts as inside, since where it leads is not where it is named. */
export function writesInside(directory: string, file: string): boolean {
  const target = resolve(file);
  if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
    return true;
  const barred = statSync(directory, { throwIfNoEntry: false });
  const parent = statSync(dirname(target), { throwIfNoEntry: false });
  // With no folder to write into, or none to protect, the write cannot land inside.
  if (!barred || !parent) return false;
  let folder = realpathSync(dirname(target));
  for (;;) {
    const { dev, ino } = statSync(folder);
    if (dev === barred.dev && ino === barred.ino) return true;
    if (dirname(folder) === folder) return false;
    folder = dirname(folder);
  }
}
