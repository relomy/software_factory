import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const coordinator = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "coordinator"
);

interface Manifest {
  packageManager?: string;
  scripts?: Record<string, string>;
}

function manifest(): Manifest {
  return JSON.parse(
    readFileSync(resolve(coordinator, "package.json"), "utf8")
  ) as Manifest;
}

function preinstall(userAgent: string) {
  const script = manifest().scripts?.preinstall ?? "";
  return spawnSync("sh", ["-c", script], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, npm_config_user_agent: userAgent },
  });
}

test("the coordinator project pins an exact pnpm", () => {
  assert.match(manifest().packageManager ?? "", /^pnpm@\d+\.\d+\.\d+$/);
});

test("the coordinator preinstall guard accepts pnpm", () => {
  const result = preinstall("pnpm/12.26.0 npm/? node/v24 darwin arm64");
  assert.equal(result.status, 0, result.stderr);
});

test("the coordinator preinstall guard rejects npm and names pnpm", () => {
  const result = preinstall("npm/11.0.0 node/v24 darwin arm64");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /pnpm/);
});

test("the coordinator preinstall guard rejects an absent user agent", () => {
  assert.notEqual(preinstall("").status, 0);
});

test("pnpm refuses a wrong version and allows no dependency build scripts", () => {
  const settings = readFileSync(
    resolve(coordinator, "pnpm-workspace.yaml"),
    "utf8"
  );
  assert.match(settings, /^pmOnFail: error$/m);
  assert.match(settings, /^allowBuilds: \{\}$/m);
});
