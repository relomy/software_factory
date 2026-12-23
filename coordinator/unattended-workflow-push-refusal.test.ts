// A push GitHub refuses for a workflow file ends no GitHub access; every other push failure still does.
import assert from "node:assert/strict";
import test from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGuardedGit } from "./publication.ts";
import { fixture, unattendedWriterAccess } from "./unattended-fixture.ts";
import { WorkflowPushRefused } from "./workflow-files-need-human.ts";

// The line GitHub sent for the first push of a real run, verbatim from issue #1392 (see `WORKFLOW_REFUSAL` in `push-output.ts`).
const REFUSAL =
  "[remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/factory.yml` without `workflows` permission)";

for (const [name, stdout, exit] of [
  ["a workflow refusal", `!\trefs/heads/x:refs/heads/x\t${REFUSAL}`, 1],
  [
    "another rejection",
    "!\trefs/heads/x:refs/heads/x\t[remote rejected] (hook declined)",
    1,
  ],
] as const)
  test(`${name} on push ${name === "a workflow refusal" ? "keeps" : "ends"} GitHub access`, () =>
    fixture(async ({ fetch, args, root, repo, state }) => {
      let calls = 0;
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        gh: async () => {
          calls++;
          return "fixture";
        },
      });
      const bin = join(root, "bin");
      await mkdir(bin);
      await writeFile(
        join(bin, "git"),
        `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'push') {
  console.log(${JSON.stringify(stdout)});
  process.exit(${exit});
}
process.exit(spawnSync('/usr/bin/git', args, {stdio:'inherit'}).status ?? 1);
`,
        { mode: 0o700 },
      );
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:${previous}`;
      try {
        const run = createGuardedGit({
          repositoryPath: repo,
          remote: "origin",
          env: {},
          access: session.gitAccess,
          diagnosticsDirectory: join(state, "diagnostics", "push-test"),
          secrets: () => [],
        });
        const push = run(
          [
            "push",
            "--porcelain",
            "https://github.com/example/fixture.git",
            "HEAD:refs/heads/x",
          ],
          repo,
          { transport: "validated-push" },
        );
        if (name === "a workflow refusal") {
          await assert.rejects(push, WorkflowPushRefused);
          await session.gh(["pr", "view"]);
          assert.equal(calls, 1);
        } else {
          await assert.rejects(push, /Unattended GitHub access failed/);
          await assert.rejects(session.gh(["pr", "view"]), /stopped/);
          assert.equal(calls, 0);
        }
      } finally {
        process.env.PATH = previous;
      }
    }));
