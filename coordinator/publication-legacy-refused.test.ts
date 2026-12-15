// A saved run without a run repository predates independent publication: publishing it is refused and no push runs.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createGitPublisher, publishDraftPullRequest } from "./publication.ts";
import {
  commitChange,
  environment,
  fakeTracker,
  reviewable,
} from "./publication-fixtures.ts";
import { fixture } from "./publication-validation-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("publishing a saved run without a run repository is refused and no push runs", async (t) => {
  const f = await fixture(t);
  const pushed = join(f.root, "push-started");
  const bin = join(f.root, "git");
  await writeFile(
    bin,
    `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("push")) writeFileSync(${JSON.stringify(pushed)}, "push");
process.exit(spawnSync("/usr/bin/git", args, { stdio: "inherit" }).status ?? 1);
`,
    { mode: 0o700 },
  );
  const publisher = createGitPublisher({
    secrets: () => [],
    repositoryPath: f.source,
    repo: undefined,
    access: undefined,
    diagnosticsDirectory: undefined,
    env: { PATH: `${f.root}:${process.env.PATH}` },
  });
  await assert.rejects(
    publisher.publishBranch({
      branch: "factory/issue-8",
      commit: f.startingCommit,
      startingCommit: f.startingCommit,
    }),
    /predates independent publication.*re-run/su,
  );
  assert.equal(existsSync(pushed), false);
});

test("publishing a draft pull request for a saved run without a run repository fails and updates no ref", () =>
  environment(async ({ remote, work }) => {
    const main = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "impl");
    const head = await commitChange(work, "two\n");
    await assert.rejects(
      publishDraftPullRequest({
        publication: {
          git: createGitPublisher({ secrets: () => [], repositoryPath: work }),
          tracker: fakeTracker([]),
        },
        ...reviewable(head, { startingCommit: main }),
      }),
      /predates independent publication/u,
    );
    assert.equal(git(remote, "branch", "--list", "factory/*"), "");
  }));
