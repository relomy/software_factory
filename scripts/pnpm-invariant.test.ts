import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The trusted manual product CI script and its workflow run a pinned older
// product revision that still has an npm lockfile; they stay on npm.
const pnpmProjects = [".", "coordinator", "coordinator/browser-tools"];
const pinnedProjects = [".", "coordinator"];

function read(path: string): string {
  return readFileSync(resolve(repositoryRoot, path), "utf8");
}

test("no npm lockfile is tracked in a pnpm project", () => {
  const result = spawnSync("git", ["ls-files", "--", "*package-lock.json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const tracked = result.stdout.split("\n").filter(Boolean);
  const offenders = tracked.filter((path) =>
    pnpmProjects.some(
      (project) =>
        path === (project === "." ? "" : `${project}/`) + "package-lock.json"
    )
  );
  assert.deepEqual(offenders, []);
});

for (const project of pinnedProjects) {
  const prefix = project === "." ? "" : `${project}/`;

  test(`${project} pins an exact pnpm and refuses npm installs`, () => {
    const manifest = JSON.parse(read(`${prefix}package.json`)) as {
      packageManager?: string;
      scripts?: Record<string, string>;
    };
    assert.match(manifest.packageManager ?? "", /^pnpm@\d+\.\d+\.\d+$/);
    assert.match(manifest.scripts?.preinstall ?? "", /pnpm/);
  });

  test(`${project} makes pnpm fail on a version mismatch`, () => {
    assert.match(read(`${prefix}pnpm-workspace.yaml`), /^pmOnFail: error$/m);
  });
}

test("the root pin matches the coordinator pin", () => {
  const pin = (path: string) =>
    (JSON.parse(read(path)) as { packageManager: string }).packageManager;
  assert.equal(pin("package.json"), pin("coordinator/package.json"));
});

test("the root project allows only @swc/core to run build scripts", () => {
  const settings = read("pnpm-workspace.yaml");
  assert.match(settings, /^allowBuilds:\n {2}"?@swc\/core"?: true\n?$/m);
  assert.equal(settings.match(/^ {2}\S.*: /gm)?.length, 1);
});
