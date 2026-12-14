// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it as nodeTest } from "node:test";
import { testWithSeatbelt as it } from "./test-capabilities.ts";
import { createGitPublisher } from "./publication.ts";
import { fixture, ref } from "./publication-validation-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const branch = "factory/issue-8";

for (const independent of [false, true]) {
  const test = independent ? it : nodeTest;
  test(`the ${independent ? "run-repository" : "legacy"} publisher records transport before an uncertain push`, async (t) => {
    const f = await fixture(t);
    const marker = join(f.root, "push-started");
    const bin = join(f.root, "git");
    await writeFile(
      bin,
      `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const args = process.argv.slice(2);
const transport = args[0] === "push";
if (transport && !existsSync(${JSON.stringify(marker)})) process.exit(93);
const result = spawnSync("/usr/bin/git", args, { stdio: "inherit" });
if (transport && result.status === 0) {
  console.error("fixture disconnected after push");
  process.exit(128);
}
process.exit(result.status ?? 1);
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
    const commit = independent ? f.commitInRun() : f.startingCommit;
    const runRepository = independent ? f.runRepository : undefined;
    await assert.rejects(
      publisher.publishBranch({
        branch,
        commit,
        startingCommit: "0".repeat(40),
        runRepository,
        async onPush() {
          assert.fail(
            "Transport must not start after ancestry validation fails",
          );
        },
      }),
      /does not descend/u,
    );
    let calls = 0;
    await assert.rejects(
      publisher.publishBranch({
        branch,
        commit,
        startingCommit: f.startingCommit,
        runRepository,
        async onPush() {
          assert.equal(git(f.remote, "for-each-ref", ref), "");
          calls++;
          await writeFile(marker, "");
        },
      }),
      /fixture disconnected after push|exit=128/u,
    );
    assert.equal(calls, 1);
    assert.equal(git(f.remote, "rev-parse", ref), commit);
  });
}

it("run-repository preflight and hook rejections do not record transport", async (t) => {
  const f = await fixture(t);
  const commit = f.commitInRun();
  const args = {
    branch,
    commit,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
    async onPush() {
      assert.fail("Transport must not start after rejection");
    },
  };
  await assert.rejects(
    f.publisher.publishBranch({ ...args, expectedRemoteSha: f.startingCommit }),
    /Publication destination changed/u,
  );
  await writeFile(
    join(f.repo, ".git", "hooks", "pre-push"),
    "#!/bin/sh\nexit 13\n",
    {
      mode: 0o700,
    },
  );
  await assert.rejects(
    f.publisher.publishBranch(args),
    /pre-push hook exited/u,
  );
  assert.equal(git(f.remote, "for-each-ref", ref), "");
});
