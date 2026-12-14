import { realpathSync } from "node:fs";
import { relative } from "node:path";

// The name a test file is counted under, shared by the spawn-count preload (which
// names its own entry point) and the unit runner (which names the files it was
// given), so the two cannot drift apart. Both sides are resolved, because the
// temporary directory is a symlink on macOS. Throws when either does not exist.
export function owningTestFileName(
  file: string,
  cwd: string = process.cwd(),
): string {
  return relative(realpathSync(cwd), realpathSync(file));
}
