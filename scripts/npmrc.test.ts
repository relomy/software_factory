import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("npm keeps npx install prompts disabled in each project root", () => {
  // npm sets npm_execpath; a direct `node scripts/run-unit-tests.mjs` run uses npm from PATH.
  const npmCli = process.env.npm_execpath;
  const [command, prefix] = npmCli ? [process.execPath, [npmCli]] : ["npm", []];

  const env = { ...process.env };
  delete env.npm_config_yes;
  delete env.NPM_CONFIG_YES;

  for (const directory of [".", "coordinator", "scripts"]) {
    const result = spawnSync(command, [...prefix, "config", "get", "yes"], {
      cwd: resolve(repositoryRoot, directory),
      encoding: "utf8",
      env,
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "false", `npm config in ${directory}`);
  }
});

test("npm writes no package-lock.json in the pnpm-only root and coordinator projects", () => {
  const npmCli = process.env.npm_execpath;
  const [command, prefix] = npmCli ? [process.execPath, [npmCli]] : ["npm", []];
  const env = { ...process.env };
  delete env.npm_config_package_lock;
  delete env.NPM_CONFIG_PACKAGE_LOCK;

  // Listed here on purpose: a test must not derive its expectations from
  // scripts/project-install.ts, the code whose project set it checks.
  for (const directory of [".", "coordinator"]) {
    const result = spawnSync(
      command,
      [...prefix, "config", "get", "package-lock"],
      { cwd: resolve(repositoryRoot, directory), encoding: "utf8", env },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "false", `npm config in ${directory}`);
  }
});
