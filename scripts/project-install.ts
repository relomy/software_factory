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

const NPM: ProjectInstall = {
  lockfile: "package-lock.json",
  command: "npm",
  args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
};

const PNPM: ProjectInstall = {
  lockfile: "pnpm-lock.yaml",
  command: "pnpm",
  args: ["install", "--frozen-lockfile", "--ignore-scripts"],
};

// Keyed by project directory relative to the repository root.
const PROJECTS: Record<string, ProjectInstall> = {
  ".": NPM,
  coordinator: PNPM,
};

// True when the directory's package.json lists anything to install.
export function declaresDependencies(directory: string): boolean {
  const path = join(directory, "package.json");
  if (!existsSync(path)) return false;
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<
    string,
    unknown
  >;
  return ["dependencies", "devDependencies", "optionalDependencies"].some(
    (key) => Object.keys((manifest[key] as object) ?? {}).length > 0
  );
}

export function projectInstall(directory: string): ProjectInstall {
  const install = PROJECTS[directory];
  if (!install) throw new Error(`No install is defined for "${directory}"`);
  return install;
}
