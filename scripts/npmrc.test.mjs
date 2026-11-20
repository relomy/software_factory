import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("npm keeps npx install prompts disabled in each project root", () => {
  const npmCli = process.env.npm_execpath;
  assert.ok(
    npmCli,
    "npm_execpath must be set when running this test through npm"
  );

  const env = { ...process.env };
  delete env.npm_config_yes;
  delete env.NPM_CONFIG_YES;

  for (const directory of [".", "coordinator", "scripts"]) {
    const result = spawnSync(
      process.execPath,
      [npmCli, "config", "get", "yes"],
      { cwd: resolve(repositoryRoot, directory), encoding: "utf8", env }
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "false", `npm config in ${directory}`);
  }
});
