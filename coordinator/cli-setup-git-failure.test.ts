import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  commitFile,
  factoryJson,
  recordingRunners,
  withRoot,
  writeTask,
} from "./cli-config-fixtures.ts";
import { main } from "./cli.ts";
import { coordinatorIdentity } from "./cli-fixture-identity.mjs";
import { privateGitSetup } from "./private-git-setup.ts";
import { openRecordedSetup, recorder } from "./task-sandboxes-fixtures.mjs";

const command = "uv sync --locked --all-groups";
const diagnostic = (remote: string) =>
  [
    "error: Failed to download and build a dependency",
    "  cause: Git operation failed",
    "  cause: failed to fetch branch or tag `main`",
    `  cause: process didn't exit successfully: \`/usr/bin/git fetch --force --update-head-ok '${remote}' '+refs/heads/main:refs/remotes/origin/main'\` (exit status: 128)`,
    "         --- stderr",
    "         fatal: raw-output-fixture",
  ].join("\n");

test("run summarizes an ungranted uv Git fetch failure with only the canonical GitHub repository", (t) =>
  withRoot(async ({ root, repository, stateDir }) => {
    const head = await commitFile(
      repository,
      ".factory.json",
      factoryJson({ setup: [command], checks: ["true"] }),
      "configure setup"
    );
    const taskPath = await writeTask(root, { id: "uv-setup", input: { head } });
    const prepare = privateGitSetup({
      sourcePath: repository,
      directory: join(root, "inputs"),
      grantsDirectory: join(root, "absent"),
      executeGit: async (args, options) =>
        (await promisify(execFile)("git", args, options)).stdout,
    });
    const setup = recorder({
      exec: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: diagnostic(
          "https://fixture-user:fixture-secret@github.com/Fixture/Dependency.git"
        ),
      }),
    });
    const runner = recordingRunners({
      implementation: () =>
        openRecordedSetup(
          setup,
          { cwd: repository, baseBranch: head, branch: "factory/uv-setup" },
          command,
          prepare
        ),
    });
    const log = t.mock.method(console, "log", () => {});
    const error = t.mock.method(console, "error", () => {});
    const code = await main(
      [
        "run",
        "--task",
        taskPath,
        "--repo",
        repository,
        "--state-dir",
        stateDir,
      ],
      { coordinatorIdentity, createPhaseRunner: runner.createPhaseRunner }
    );
    assert.equal(code, 2);
    const stdout = log.mock.calls
      .flatMap(({ arguments: args }) => args)
      .join("\n");
    const stderr = error.mock.calls
      .flatMap(({ arguments: args }) => args)
      .join("\n");
    const summary = JSON.parse(stdout.slice(0, stdout.indexOf("\n}") + 2)) as {
      status: string;
      error: string | null;
    };
    assert.equal(summary.status, "checks-failed");
    assert.equal(
      summary.error,
      "uv could not fetch GitHub repository fixture/dependency. If it is private, check the operator's setup grant configuration."
    );
    assert.doesNotMatch(
      stdout + stderr,
      /fixture-user|fixture-secret|raw-output-fixture|https:\/\//u
    );
  }));
