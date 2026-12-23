// What a browser review's turns ask of the runner after a fix turn (`VisualRecheck`): whether the screenshots are to be
// retaken, a directory for the retake, and which sets are complete. The runner decides, not the reviewer.
import type { VisualRecheck } from "../run-task-types.ts";
import {
  createScreenshotDirectory,
  listScreenshots,
} from "./browser-screenshots.ts";
import {
  completesRetake,
  requiredNames,
  retakeOwed,
  type ScreenshotSet,
} from "./visual-retakes.ts";

export function createVisualRecheck({
  exec,
  runtimeDirectory,
  uiPaths = [],
  screenshots,
  retakes,
  headOf,
  commit,
  beforeFix,
  unchecked,
}: {
  // A git command in the review sandbox.
  exec: (command: string) => Promise<{ stdout: string }>;
  runtimeDirectory: string;
  uiPaths: readonly string[] | undefined;
  // The first set's directory, and the commit it was taken at once the check turn has ended.
  screenshots: string;
  // Receives each complete retake.
  retakes: ScreenshotSet[];
  headOf: () => Promise<string>;
  commit: () => string | undefined;
  beforeFix: () => Promise<void>;
  unchecked: () => void;
}): VisualRecheck {
  let first: ScreenshotSet | undefined;
  const newest = async () => {
    const taken = commit();
    if (!first && taken)
      first = {
        directory: screenshots,
        commit: taken,
        names: await listScreenshots(screenshots),
      };
    return retakes.at(-1) ?? first;
  };
  let pending: string | undefined;
  return {
    beforeFix,
    owed: async (again) => {
      const set = await newest();
      if (!set || requiredNames(set).length === 0) return false;
      const head = await headOf();
      if (head === set.commit) return false;
      if (again) return true;
      try {
        const { stdout } = await exec(
          `git diff --name-only --no-renames -z ${set.commit} ${head}`,
        );
        return retakeOwed(uiPaths, stdout.split("\0").filter(Boolean));
      } catch {
        // Not knowing is no reason to leave the fix unchecked: retaking is safe.
        return true;
      }
    },
    open: async () => {
      pending = await createScreenshotDirectory(runtimeDirectory);
      return { directory: pending, names: requiredNames((await newest())!) };
    },
    close: async () => {
      const names = await listScreenshots(pending!);
      if (!completesRetake(requiredNames((await newest())!), names))
        return false;
      retakes.push({ directory: pending!, commit: await headOf(), names });
      return true;
    },
    unchecked,
  };
}
