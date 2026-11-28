// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { createGitPublisher } from "./publication.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const ref = "refs/heads/factory/issue-8";
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "factory-validation-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, "remote.git");
  const source = join(root, "source");
  const repo = join(root, "run");
  createScratchRepo(remote, { bare: true });
  createScratchRepo(source);
  git(source, "commit", "--allow-empty", "-qm", "start");
  git(source, "remote", "add", "origin", remote);
  const startingCommit = git(source, "rev-parse", "HEAD");
  git(root, "clone", "-q", "--no-hardlinks", source, repo);
  git(repo, "remote", "remove", "origin");
  const commitInRun = () => {
    git(
      repo,
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "user.name=Fixture",
      "commit",
      "--allow-empty",
      "-qm",
      "candidate"
    );
    return git(repo, "rev-parse", "HEAD");
  };
  return {
    root,
    remote,
    source,
    repo,
    startingCommit,
    commitInRun,
    runRepository: { repositoryPath: repo, sourcePath: source },
    publisher: createGitPublisher({
      repositoryPath: source,
      repo: undefined,
      access: undefined,
      diagnosticsDirectory: undefined,
    }),
  };
}

test("publication uses the approved checkout without loading its Sandcastle environment", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.repo, ".sandcastle"));
  await writeFile(
    join(f.repo, ".sandcastle", ".env"),
    "CANDIDATE_SETTING=fixture-value\n"
  );
  await writeFile(
    join(f.repo, "pyproject.toml"),
    '[project]\nname = "fixture"\n'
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
    /Publication destination changed/u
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
    { mode: 0o700 }
  );
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  try {
    await assert.rejects(
      f.publisher.publishBranch(args),
      /the approved commit arrived during validation/u
    );
  } finally {
    process.env.PATH = previous;
  }
  assert.equal(git(f.remote, "rev-parse", ref), head);
});

test("remote inspection and publication reject embedded HTTPS credentials before transport", async (t) => {
  const f = await fixture(t);
  const head = f.commitInRun();
  git(
    f.source,
    "remote",
    "set-url",
    "origin",
    "https://fixture-user:fixture-pass@example.invalid/repo"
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
    safeError
  );
});

test("independent unattended validation rejects a failed hook and stops later GitHub calls", async (t) => {
  const { root, source: repo, repo: home } = await fixture(t);
  const state = join(root, "state");
  const controller = new AbortController();
  await writeFile(
    join(home, ".git", "hooks", "pre-push"),
    "#!/bin/sh\necho fixture-hook-output >&2\nexit 7\n",
    { mode: 0o700 }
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
    { mode: 0o700 }
  );
  git(
    repo,
    "remote",
    "set-url",
    "origin",
    "https://github.com/example/fixture.git"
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
          /hook failure; publication validation; exit=7/u
        );
        assert.doesNotMatch(error.message, /fixture-hook-output/u);
        return true;
      }
    );
    assert.throws(() => access.assertActive(), /hook failure/u);
  } finally {
    process.env.PATH = previous;
  }
});
