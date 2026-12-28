// Homebrew's GNU `sed`, which the model and review sandboxes get as `sed` (docs/coordinator/sandbox-boundaries.md).
// The directory holds only `sed`, so no other tool changes. Checks, baseline and publication validation never get it.
import { existsSync } from "node:fs";

export const GNU_SED_DIRECTORY = "/opt/homebrew/opt/gnu-sed/libexec/gnubin";

// The directory to put on the agent sandboxes' PATH, or `undefined` after one log line when GNU `sed` is missing.
export function gnuSedDirectory({
  exists = existsSync,
  log = console.error,
}: {
  exists?: (path: string) => boolean;
  log?: (line: string) => void;
} = {}) {
  if (exists(GNU_SED_DIRECTORY)) return GNU_SED_DIRECTORY;
  log(
    `GNU sed is not installed (${GNU_SED_DIRECTORY} is missing; brew install gnu-sed): agent sandboxes keep the BSD sed`,
  );
  return undefined;
}
