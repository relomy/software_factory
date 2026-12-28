// The temp folders of an ended successful run that `prune` removes: the `agent-*` and `check-*` entries directly under
// `<run directory>/tmp`. Everything else in `tmp/` stays. Private to `prune.ts`.
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { isMissing } from "../missing-file.ts";

const TEMPORARY_NAME = /^(?:agent|check)-/u;

/** Whether the path is one entry of that kind directly under a run directory's `tmp/`. */
export const isTemporaryOutput = (path: string) =>
  TEMPORARY_NAME.test(basename(path)) &&
  basename(dirname(path)) === "tmp" &&
  !path.split(sep).includes(".git");

/**
 * The `agent-*` and `check-*` entries under `tmp/` of a run directory, and the real `tmp/` directory that must contain
 * each. The run directory must sit directly in `runtime/` and `tmp/` must be a real directory, not a link; an entry that
 * is a link is listed like any other and is unlinked by the removal, never followed.
 */
export async function temporaryOutput(
  run: string,
  runtimeReal: string | undefined,
): Promise<{ paths: string[]; container: string }> {
  const none = { paths: [], container: "" };
  let runReal: string;
  try {
    runReal = await realpath(run);
  } catch (error) {
    if (isMissing(error, { notADirectory: true })) return none;
    throw error;
  }
  if (runtimeReal === undefined || dirname(runReal) !== runtimeReal)
    return none;
  const container = join(runReal, "tmp");
  try {
    if (!(await lstat(container)).isDirectory()) return none;
    const names = (await readdir(container)).sort();
    return {
      paths: names
        .filter((name) => TEMPORARY_NAME.test(name))
        .map((name) => join(container, name)),
      container,
    };
  } catch (error) {
    if (isMissing(error, { notADirectory: true })) return none;
    throw error;
  }
}
