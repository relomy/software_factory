// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import {
  createGitPublisher,
  createProductionPublication,
} from "./publication.ts";
import { fixture, ref } from "./publication-validation-fixtures.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("publication uses the approved checkout without loading its Sandcastle environment", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.repo, ".sandcastle"));
  await writeFile(
    join(f.repo, ".sandcastle", ".env"),
    "CANDIDATE_SETTING=fixture-value\n",
  );
  await writeFile(
    join(f.repo, "pyproject.toml"),
    '[project]\nname = "fixture"\n',
  );
  git(f.repo, "add", "-f", ".sandcastle/.env");
  git(f.repo, "add", "pyproject.toml");
  await f.publisher.publishBranch({
    branch: "factory/issue-8",
    commit: f.commitInRun(),
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
    setupCommands: [
      'test -f .sandcastle/.env && test -z "$CANDIDATE_SETTING"',
      "cmp pyproject.toml ../../../pyproject.toml",
    ],
  });
});

test("publication validation runs setup with the dotnet shim first on PATH and MSBuild node reuse and the shared compiler server off", async (t) => {
  const f = await fixture(t);
  await f.publisher.publishBranch({
    branch: "factory/issue-8",
    commit: f.commitInRun(),
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
    setupCommands: [
      'test "$MSBUILDDISABLENODEREUSE" = 1',
      'test "$UseSharedCompilation" = false',
      'test -n "$DOTNET_CLI_HOME"',
      'case "$(command -v dotnet)" in */dotnet/bin/dotnet) ;; *) exit 1 ;; esac',
    ],
  });
});

test("production publication uses prepared Git config on a read-only setup mount", async (t) => {
  const f = await fixture(t);
  const head = f.commitInRun();
  const fixtureToken = "fixture-writer-token";
  const dependencyUrl = "file:///nonexistent/factory-fixture-dependency";
  let preparedDirectory;
  const { git: publisher } = createProductionPublication({
    session: fakeWriterSession({
      mode: "explicit-credential",
      token: fixtureToken,
    }),
    repositoryPath: f.source,
    repo: "example/fixture",
    tracker: {} as Parameters<typeof createProductionPublication>[0]["tracker"],
    base: undefined,
    closes: undefined,
    diagnosticsDirectory: undefined,
    createSetupPreparer: ({ sourcePath, directory, secrets }) => {
      assert.equal(sourcePath, f.source);
      assert.equal(secrets?.()[0], fixtureToken);
      return async ({ cwd, revision }) => {
        assert.equal(revision, head);
        assert.equal(git(cwd, "rev-parse", "HEAD"), head);
        git(
          cwd,
          "clone",
          "--quiet",
          "--bare",
          "--no-hardlinks",
          f.repo,
          directory,
        );
        preparedDirectory = await realpath(directory);
        const gitConfig = join(preparedDirectory, "gitconfig");
        git(
          cwd,
          "config",
          "--file",
          gitConfig,
          `url.file://${preparedDirectory}.insteadOf`,
          dependencyUrl,
        );
        return {
          directory: preparedDirectory,
          gitConfig,
          gitOrigins: [dependencyUrl],
          cleanup: async () => {},
        };
      };
    },
  });
  await publisher.publishBranch({
    branch: "factory/issue-8",
    commit: head,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
    setupCommands: [
      `test "$(git ls-remote ${dependencyUrl} HEAD | cut -f 1)" = ${head}`,
      'test -r "$GIT_CONFIG_GLOBAL" && ! (echo changed >> "$GIT_CONFIG_GLOBAL")',
    ],
  });
  assert.equal(git(f.remote, "rev-parse", ref), head);
  assert.ok(preparedDirectory);
  await assert.rejects(stat(preparedDirectory), { code: "ENOENT" });
});

test("publication reports when the approved commit arrives after validation", async (t) => {
  const f = await fixture(t);
  const head = f.commitInRun();
  git(f.remote, "fetch", "-q", f.repo, head);
  const args = {
    branch: "factory/issue-8",
    commit: head,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
  };
  await assert.rejects(
    f.publisher.publishBranch({ ...args, expectedRemoteSha: f.startingCommit }),
    /Publication destination changed/u,
  );
  const bin = join(f.root, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "git"),
    `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "push") {
  const result = spawnSync("/usr/bin/git", ["--git-dir", ${JSON.stringify(f.remote)}, "update-ref", ${JSON.stringify(ref)}, ${JSON.stringify(head)}], {stdio: "inherit"});
  if (result.status !== 0) process.exit(result.status ?? 1);
}
process.exit(spawnSync("/usr/bin/git", args, {stdio: "inherit"}).status ?? 1);
`,
    { mode: 0o700 },
  );
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  try {
    await assert.rejects(
      f.publisher.publishBranch(args),
      /the approved commit arrived during validation/u,
    );
  } finally {
    process.env.PATH = previous;
  }
  assert.equal(git(f.remote, "rev-parse", ref), head);
});

it("remote inspection and publication reject embedded HTTPS credentials before transport", async (t) => {
  const f = await fixture(t);
  const head = f.commitInRun();
  git(
    f.source,
    "remote",
    "set-url",
    "origin",
    "https://fixture-user:fixture-pass@example.invalid/repo",
  );
  const args = { branch: "factory/issue-8", runRepository: f.runRepository };
  const safeError = (error: unknown) =>
    error instanceof Error &&
    /without embedded credentials/u.test(error.message) &&
    !/fixture-pass/u.test(error.message);
  await assert.rejects(f.publisher.remoteBranchSha(args), safeError);
  await assert.rejects(
    f.publisher.publishBranch({
      ...args,
      commit: head,
      startingCommit: f.startingCommit,
    }),
    safeError,
  );
});

test("independent unattended validation rejects a failed hook and stops later GitHub calls", async (t) => {
  const { root, source: repo, repo: home } = await fixture(t);
  const state = join(root, "state");
  const controller = new AbortController();
  await writeFile(
    join(home, ".git", "hooks", "pre-push"),
    "#!/bin/sh\necho fixture-hook-output >&2\nexit 7\n",
    { mode: 0o700 },
  );
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "git"),
    `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "ls-remote") process.exit(0);
if (args[0] === "push") process.exit(93);
process.exit(spawnSync("/usr/bin/git", args, {stdio: "inherit"}).status ?? 1);
`,
    { mode: 0o700 },
  );
  git(
    repo,
    "remote",
    "set-url",
    "origin",
    "https://github.com/example/fixture.git",
  );
  const access = {
    assertActive: () => controller.signal.throwIfAborted(),
    reject(message: string) {
      const error = new Error(message);
      controller.abort(error);
      return error;
    },
  };
  const publisher = createGitPublisher({
    secrets: () => [],
    repositoryPath: repo,
    repo: undefined,
    access,
    diagnosticsDirectory: join(state, "validation"),
  });
  const commit = git(home, "rev-parse", "HEAD");
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  try {
    await assert.rejects(
      publisher.publishBranch({
        branch: "factory/diagnostic",
        commit,
        startingCommit: commit,
        runRepository: { repositoryPath: home, sourcePath: repo },
      }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(controller.signal.reason, error);
        assert.match(
          error.message,
          /hook failure; publication validation; exit=7/u,
        );
        assert.doesNotMatch(error.message, /fixture-hook-output/u);
        return true;
      },
    );
    assert.throws(() => access.assertActive(), /hook failure/u);
  } finally {
    process.env.PATH = previous;
  }
});
