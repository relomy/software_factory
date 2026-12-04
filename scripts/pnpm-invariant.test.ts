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

interface Manifest {
  packageManager?: string;
  scripts?: Record<string, string>;
}

function manifest(prefix: string): Manifest {
  return JSON.parse(read(`${prefix}package.json`)) as Manifest;
}

// Runs the manifest's own preinstall script as npm or pnpm would.
function preinstall(prefix: string, userAgent: string) {
  return spawnSync("sh", ["-c", manifest(prefix).scripts?.preinstall ?? ""], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, npm_config_user_agent: userAgent },
  });
}

for (const project of pinnedProjects) {
  const prefix = project === "." ? "" : `${project}/`;

  test(`${project} pins an exact pnpm`, () => {
    assert.match(manifest(prefix).packageManager ?? "", /^pnpm@\d+\.\d+\.\d+$/);
  });

  test(`${project} preinstall guard accepts pnpm`, () => {
    const result = preinstall(
      prefix,
      "pnpm/12.26.0 npm/? node/v24 darwin arm64"
    );
    assert.equal(result.status, 0, result.stderr);
  });

  test(`${project} preinstall guard rejects npm and names pnpm`, () => {
    const result = preinstall(prefix, "npm/11.0.0 node/v24 darwin arm64");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /pnpm/);
  });

  test(`${project} preinstall guard rejects an absent user agent`, () => {
    assert.notEqual(preinstall(prefix, "").status, 0);
  });

  test(`${project} makes pnpm fail on a version mismatch`, () => {
    assert.match(read(`${prefix}pnpm-workspace.yaml`), /^pmOnFail: error$/m);
  });
}

test("the coordinator project allows no dependency build scripts", () => {
  assert.match(read("coordinator/pnpm-workspace.yaml"), /^allowBuilds: \{\}$/m);
});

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
