// Unattended push and fetch never open a submodule transport, whatever the recursive configuration.
import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./cli.ts";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { writeFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createGitPublisher } from "./publication.ts";
import { resolveReviewComparison } from "./review-comparison.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import { fixture, unattendedWriterAccess } from "./unattended-fixture.ts";

for (const transport of ["push", "fetch", "missing-commit fetch"])
  test(`unattended ${transport} never opens a submodule transport despite recursive configuration`, () =>
    fixture(async ({ fetch, args, root, repo, state }) => {
      const subSource = createScratchRepo(join(root, "sub-source"));
      git(subSource, "config", "user.email", "test@example.invalid");
      git(subSource, "config", "user.name", "Test");
      git(subSource, "commit", "--allow-empty", "-qm", "seed");
      git(
        repo,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        subSource,
        "sub",
      );
      git(repo, "commit", "-qam", "add submodule");
      const remote = join(root, "parent.git");
      git(root, "clone", "-q", "--bare", repo, remote);
      const sub = join(repo, "sub");
      git(sub, "config", "user.email", "test@example.invalid");
      git(sub, "config", "user.name", "Test");
      git(sub, "commit", "--allow-empty", "-qm", "unpushed submodule commit");
      git(
        sub,
        "remote",
        "set-url",
        "origin",
        "ssh://git@example.invalid/sub.git",
      );
      git(repo, "commit", "-qam", "advance submodule");
      const head = git(repo, "rev-parse", "HEAD");
      if (transport !== "push")
        git(repo, "push", "--recurse-submodules=no", remote, "HEAD:main");
      let missingHead;
      const taskFile = join(root, "task.json");
      if (transport === "missing-commit fetch") {
        const author = join(root, "author");
        git(root, "clone", "-q", remote, author);
        git(author, "config", "user.email", "test@example.invalid");
        git(author, "config", "user.name", "Test");
        git(author, "commit", "--allow-empty", "-qm", "remote-only commit");
        missingHead = git(author, "rev-parse", "HEAD");
        git(author, "push", "-q", "origin", "HEAD:main");
        await writeFile(
          taskFile,
          JSON.stringify({
            id: "recursion-test",
            request: "Fixture",
            input: { head: missingHead },
          }),
        );
      }
      git(repo, "config", "push.recurseSubmodules", "only");
      git(repo, "config", "fetch.recurseSubmodules", "true");
      git(repo, "config", "submodule.recurse", "true");
      git(repo, "config", "submodule.sub.fetchRecurseSubmodules", "true");
      const session = await unattendedWriterAccess(args, {
        gh: async () => "fixture",
        stateDirectory: state,
        fetch,
      });
      const marker = join(root, "ssh-used");
      const ssh = join(root, "ssh-sentinel");
      await writeFile(
        ssh,
        `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(marker)}, 'SSH invoked\\n');\nprocess.exit(42);\n`,
        { mode: 0o700 },
      );
      const bin = join(root, "bin");
      await mkdir(bin);
      // Only the approved parent destination is translated to a disposable local
      // remote. Real Git handles recursion; any submodule SSH call hits the sentinel.
      await writeFile(
        join(bin, "git"),
        `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
if (['push', 'fetch'].includes(args[0])) {
  for (let i = 1; i < args.length; i++)
    if (['origin', 'https://github.com/example/fixture.git'].includes(args[i])) args[i] = ${JSON.stringify(remote)};
}
process.exit(spawnSync('/usr/bin/git', args, {stdio:'inherit'}).status ?? 1);
`,
        { mode: 0o700 },
      );
      const previous = {
        PATH: process.env.PATH,
        GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND,
        GIT_SSH_VARIANT: process.env.GIT_SSH_VARIANT,
      };
      process.env.PATH = `${bin}:${previous.PATH}`;
      process.env.GIT_SSH_COMMAND = ssh;
      process.env.GIT_SSH_VARIANT = "ssh";
      let failure;
      try {
        if (transport === "push")
          await createGitPublisher({
            secrets: () => [],
            repositoryPath: repo,
            access: session.gitAccess,
          }).publishBranch({
            branch: "factory/test",
            commit: head,
            startingCommit: head,
          });
        else if (transport === "fetch")
          assert.equal(
            resolveReviewComparison({
              repositoryPath: repo,
              head,
              baseBranch: "main",
              access: session.gitAccess,
            }).targetTip,
            head,
          );
        else {
          const taskArgs = [...args];
          taskArgs.splice(taskArgs.indexOf("--issue"), 2, "--task", taskFile);
          await assert.rejects(
            main(taskArgs, {
              fetch,
              gh: async () => "fixture",
              createPhaseRunner: () => {
                throw new Error("fetch completed before runner");
              },
            }),
            /fetch completed before runner/,
          );
          assert.equal(git(repo, "rev-parse", "FETCH_HEAD"), missingHead);
        }
      } catch (error) {
        failure = error;
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      await assert.rejects(readFile(marker), { code: "ENOENT" });
      if (failure) throw failure;
      if (transport === "push")
        assert.equal(git(remote, "rev-parse", "refs/heads/factory/test"), head);
    }));
