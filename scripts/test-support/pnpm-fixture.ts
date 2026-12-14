import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function pnpmAvailable(): boolean {
  try {
    execFileSync("pnpm", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// An app with one `file:` dependency and a pnpm lockfile, so a frozen install
// needs no network. The caller stages and commits the files.
export function writeFileDependencyProject(directory: string): void {
  mkdirSync(join(directory, "vendor/dep"), { recursive: true });
  writeFileSync(
    join(directory, "vendor/dep/package.json"),
    JSON.stringify({ name: "dep", version: "1.0.0" }),
  );
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({
      name: "app",
      version: "1.0.0",
      dependencies: { dep: "file:vendor/dep" },
    }),
  );
  execFileSync("pnpm", ["install", "--lockfile-only"], { cwd: directory });
}
