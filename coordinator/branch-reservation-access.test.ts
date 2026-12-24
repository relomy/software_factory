// A refused reservation push does not end the unattended session's GitHub access, where any other failed push does
// (docs/coordinator/writer-identity.md).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGitPublisher } from "./publication.ts";
import { initializeRunRepository } from "./run-repository.ts";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import { fixture, unattendedWriterAccess } from "./unattended-fixture.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

test("a refused reservation push reports a failure and leaves GitHub access open", () =>
  fixture(async ({ fetch, args, root, repo, state }) => {
    const remote = join(root, "remote.git");
    createScratchRepo(remote, { bare: true });
    const startingCommit = git(repo, "rev-parse", "HEAD");
    git(repo, "update-ref", "refs/remotes/origin/main", startingCommit);
    const runRepository = await initializeRunRepository({
      sourcePath: repo,
      startingCommit,
      runId: "run-1",
      taskId: "issue-8",
      taskRef: "refs/heads/factory-work",
      directory: join(root, "runtime"),
      git,
      record: async () => {},
    });
    let ghCalls = 0;
    const session = await unattendedWriterAccess(args, {
      stateDirectory: state,
      fetch,
      gh: async () => {
        ghCalls++;
        return "fixture";
      },
    });
    const bin = join(root, "bin");
    await mkdir(bin);
    // Translate the approved destination to the local remote; refuse every push.
    await writeFile(
      join(bin, "git"),
      `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
if (['push', 'ls-remote'].includes(args[0])) {
  const at = args[0] === 'push' ? args.length - 2 : 1;
  if (args[at] !== 'https://github.com/example/fixture.git') process.exit(92);
  args[at] = ${JSON.stringify(remote)};
  if (args[0] === 'push') {
    console.error('remote: refusing to allow a GitHub App to create or update workflow');
    process.exit(1);
  }
}
process.exit(spawnSync('/usr/bin/git', args, {stdio:'inherit'}).status ?? 1);
`,
      { mode: 0o700 },
    );
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous}`;
    try {
      const publisher = createGitPublisher({
        secrets: () => [],
        repositoryPath: repo,
        access: session.gitAccess,
        diagnosticsDirectory: join(state, "diagnostics", "reservation"),
      });
      const result = await publisher.reserveBranch({
        branch: "factory/issue-8",
        startingCommit,
        runRepository,
      });
      assert.equal(result.outcome, "failed");
      assert.match(
        (result as { error: string }).error,
        /^git push; category=process-exit; exit=1/u,
      );
      assert.equal(await session.gh(["pr", "view"]), "fixture");
      assert.equal(ghCalls, 1);
    } finally {
      process.env.PATH = previous;
    }
  }));
