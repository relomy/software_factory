// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { TestContext } from "node:test";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import { runIndependentAcceptance } from "./independent-acceptance.ts";
import { createGitPublisher } from "./publication.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

// A source checkout with no hooks of its own: the gate supplies the fixture pre-push hook (#437).
async function fixture(t: TestContext) {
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
  createScratchRepo(remote, { bare: true });
  createScratchRepo(source);
  await writeFile(join(source, "README.md"), "source\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "one");
  const options = {
    sourcePath: source,
    directory: join(root, "runtime"),
    remote,
    git: (cwd: string, ...args: string[]) => git(cwd, ...args),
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

// A publisher that pushes the way a publication path would if it ignored the target's pre-push hook.
// `skipFor` names the branch suffixes whose push skips the hook.
function hooklessPublisher(f: { remote: string }, skipFor: string[]) {
  return (publisher: Parameters<typeof createGitPublisher>[0]) => {
    const real = createGitPublisher(publisher);
    return {
      changedFiles: real.changedFiles,
      remoteBranchSha: real.remoteBranchSha,
      async publishBranch(call: Parameters<typeof real.publishBranch>[0]) {
        const { branch, commit, runRepository } = call;
        if (!skipFor.some((suffix: string) => branch.endsWith(suffix)))
          return real.publishBranch(call);
        git(
          runRepository!.repositoryPath,
          "push",
          "--no-verify",
          f.remote,
          `${commit}:refs/heads/${branch}`,
        );
        return { branch, commit };
      },
    };
  };
}

test("publishes an approved head through the fixture pre-push hook, rejects a failing candidate and reports evidence", async (t) => {
  const f = await fixture(t);
  const sourceHead = git(f.source, "rev-parse", "HEAD");
  const before = f.snapshot();

  const evidence = await runIndependentAcceptance(f.options);

  assert.equal(evidence.sourceCommit, sourceHead);
  assert.notEqual(evidence.approvedCommit, sourceHead);
  assert.equal(
    git(f.remote, "rev-parse", `refs/heads/${evidence.branch}`),
    evidence.approvedCommit,
  );
  assert.equal(evidence.remoteHead, evidence.approvedCommit);
  assert.equal(evidence.hook.exitCode, 0);
  assert.match(evidence.hook.checkout, /factory-validation-/u);
  assert.equal(evidence.rejected.published, false);
  assert.equal(evidence.rejected.hookExitCode, 1);
  assert.match(
    evidence.rejected.error,
    /Publication pre-push hook exited with code 1/u,
  );
  assert.doesNotMatch(
    evidence.rejected.error,
    /deliberate failure|TAP version/u,
  );
  assert.equal(
    git(f.remote, "for-each-ref", `refs/heads/${evidence.rejected.branch}`),
    "",
  );
  assert.equal(evidence.environment.platform, process.platform);
  assert.ok(evidence.storage.runRepositoryBytes > 0);
  assert.deepEqual(f.snapshot(), before);
});

it("refuses a source checkout with uncommitted changes", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.source, "dirty.txt"), "x\n");
  await assert.rejects(runIndependentAcceptance(f.options), /not clean/u);
});

it("fails when publication does not run the pre-push hook", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    runIndependentAcceptance({
      ...f.options,
      createPublisher: hooklessPublisher(f, [""]),
    }),
    /did not run the fixture tests/u,
  );
});

test("fails when the rejected candidate is published", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    runIndependentAcceptance({
      ...f.options,
      createPublisher: hooklessPublisher(f, ["-rejected"]),
    }),
    /rejected candidate was published/u,
  );
});
