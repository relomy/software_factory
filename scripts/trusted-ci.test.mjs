import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Execute the deployed commands with separate trusted-control and hostile-source
// checkouts. GitHub's workflow_run default-branch provenance is a platform
// contract; live acceptance must verify that contract and runner access policy.
test("trusted validation executes failing tests even when the PR replaces npm test with a no-op", () => {
  const root = mkdtempSync(join(tmpdir(), "trusted-ci-git-"));
  try {
    const git = spawnSync("git", ["init", root], { encoding: "utf8" });
    assert.equal(git.status, 0, git.stderr);
    for (const dir of [
      "source/coordinator",
      "source/scripts",
      "control/scripts",
      "temp",
    ])
      mkdirSync(join(root, dir), { recursive: true });
    copyFileSync(
      "scripts/run-ci.mjs",
      join(root, "control/scripts/run-ci.mjs")
    );
    writeFileSync(
      join(root, "source/package.json"),
      JSON.stringify({ scripts: { test: "exit 0" } })
    );
    writeFileSync(
      join(root, "source/coordinator/failure.test.mjs"),
      'throw new Error("real validation failed");'
    );
    writeFileSync(
      join(root, "source/scripts/pass.test.mjs"),
      'import "node:test";'
    );
    const noop = spawnSync("npm", ["test"], {
      cwd: join(root, "source"),
      encoding: "utf8",
    });
    assert.equal(noop.status, 0, noop.stderr);
    for (const workflow of ["ci-status.yml", "fork-validation.yml"]) {
      const yaml = readFileSync(`.github/workflows/${workflow}`, "utf8");
      const command = yaml.match(
        /- name: Run deterministic tests\n\s+run: (.+)/
      )?.[1];
      assert.ok(command, workflow);
      const env = { ...process.env, RUNNER_TEMP: join(root, "temp") };
      delete env.NODE_TEST_CONTEXT;
      const result = spawnSync(command, {
        cwd: join(root, "source"),
        shell: true,
        encoding: "utf8",
        env,
      });
      assert.notEqual(result.status, 0, workflow);
      assert.match(
        result.stdout + result.stderr,
        /real validation failed|failure.test.mjs/
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
