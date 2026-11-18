// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runIndependentAcceptance } from "./independent-acceptance.mjs";
import { createGitPublisher } from "./publication.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

// A source checkout whose pre-push hook runs node's test runner, like the real hook runs `npm test`.
async function fixture(
  t,
  { hook = "node --test coordinator/*.test.mjs" } = {}
) {
  const root = await mkdtemp(join(tmpdir(), "factory-acceptance-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // The hook's nested `node --test` must act as a top-level run, not as a child of this test runner.
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => {
    if (context !== undefined) process.env.NODE_TEST_CONTEXT = context;
  });
  const source = join(root, "source");
  const remote = join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "init", "-q", "-b", "main", source);
  git(source, "config", "user.email", "factory@example.invalid");
  git(source, "config", "user.name", "Factory Test");
  await mkdir(join(source, ".githooks"));
  await writeFile(
    join(source, ".githooks", "pre-push"),
    `#!/bin/sh\n${hook}\n`
  );
  await chmod(join(source, ".githooks", "pre-push"), 0o755);
  git(source, "config", "core.hooksPath", ".githooks");
  await mkdir(join(source, "coordinator"));
  await writeFile(
    join(source, "coordinator", "ok.test.mjs"),
    'import test from "node:test";\ntest("ok", () => {});\n'
  );
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "one");
  const options = {
    sourcePath: source,
    directory: join(root, "runtime"),
    remote,
    git: (cwd, ...args) => git(cwd, ...args),
    createPublisher: createGitPublisher,
    setupCommands: [],
  };
  const snapshot = () => ({
    refs: git(source, "for-each-ref"),
    config: git(source, "config", "--local", "--list"),
    status: git(source, "status", "--porcelain"),
  });
  return { root, source, remote, options, snapshot };
}

test("publishes an approved head through the real hook, rejects a failing candidate and reports evidence", async (t) => {
  const f = await fixture(t);
  const sourceHead = git(f.source, "rev-parse", "HEAD");
  const before = f.snapshot();

  const evidence = await runIndependentAcceptance(f.options);

  assert.equal(evidence.sourceCommit, sourceHead);
  assert.notEqual(evidence.approvedCommit, sourceHead);
  assert.equal(
    git(f.remote, "rev-parse", `refs/heads/${evidence.branch}`),
    evidence.approvedCommit
  );
  assert.equal(evidence.remoteHead, evidence.approvedCommit);
  assert.equal(evidence.hook.exitCode, 0);
  assert.match(evidence.hook.checkout, /publication-/u);
  assert.equal(evidence.rejected.published, false);
  assert.notEqual(evidence.rejected.hookExitCode, 0);
  assert.equal(
    git(f.remote, "for-each-ref", `refs/heads/${evidence.rejected.branch}`),
    ""
  );
  assert.equal(evidence.environment.platform, process.platform);
  assert.ok(evidence.storage.runRepositoryBytes > 0);
  assert.deepEqual(f.snapshot(), before);
});

test("refuses a source checkout with uncommitted changes", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.source, "dirty.txt"), "x\n");
  await assert.rejects(runIndependentAcceptance(f.options), /not clean/u);
});

test("fails when the pre-push hook does not run the project tests", async (t) => {
  const f = await fixture(t, { hook: "exit 0" });
  await assert.rejects(
    runIndependentAcceptance(f.options),
    /did not run the project tests/u
  );
});

test("fails when the rejected candidate is published", async (t) => {
  const f = await fixture(t, { hook: "node --test coordinator/ok.test.mjs" });
  await assert.rejects(
    runIndependentAcceptance(f.options),
    /rejected candidate was published/u
  );
});
