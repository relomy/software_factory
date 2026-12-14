// (coordinator/ cannot import scripts/, so coordinator/browser-tools.ts and
// coordinator/hook-fixture-source.ts repeat the lockfile name and command.)
// The one place the scripts layer names a project's lockfile and its frozen,
// scripts-off install command. Scripts stay off: husky's `prepare` would write
// hooksPath into the shared git config.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ProjectInstall {
  lockfile: string;
  command: string;
  args: string[];
}

const PNPM: ProjectInstall = {
  lockfile: "pnpm-lock.yaml",
  command: "pnpm",
  args: ["install", "--frozen-lockfile", "--ignore-scripts"],
};

// The one list of projects that install here, as directories relative to the
// repository root. Loop over it rather than naming the projects again.
export const INSTALL_PROJECTS: readonly string[] = [".", "coordinator"];

// Every project installs the same way; an unknown directory is refused rather
// than guessed.
const PROJECTS: Record<string, ProjectInstall> = Object.fromEntries(
  INSTALL_PROJECTS.map((directory) => [directory, PNPM]),
);

// True when the directory's package.json lists anything to install.
export function declaresDependencies(directory: string): boolean {
  const path = join(directory, "package.json");
  if (!existsSync(path)) return false;
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<
    string,
    unknown
  >;
  return ["dependencies", "devDependencies", "optionalDependencies"].some(
    (key) => Object.keys((manifest[key] as object) ?? {}).length > 0,
  );
}

export function projectInstall(directory: string): ProjectInstall {
  const install = PROJECTS[directory];
  if (!install) throw new Error(`No install is defined for "${directory}"`);
  return install;
}
