// Unattended git transport refusals: multiple push destinations, URL-specific ambient authorization, and a
// rejected ls-remote or push that stops every later GitHub call.
import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./cli.ts";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { execFileSync } from "node:child_process";
import { writeFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createImplementationWriters } from "./gh.ts";
import { createGitPublisher } from "./publication.ts";
import { resolveReviewComparison } from "./review-comparison.ts";
import {
  fixture,
  issueReadServer,
  unattendedWriterAccess,
} from "./unattended-fixture.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("legacy unattended publication refuses multiple push destinations before transport", () =>
  fixture(async ({ fetch, args, root, repo, state }) => {
    const session = await unattendedWriterAccess(args, {
      gh: async () => "fixture",
      stateDirectory: state,
      fetch,
    });
    git(
      repo,
      "config",
      "--add",
      "remote.origin.pushurl",
      "https://github.com/example/fixture.git",
    );
    git(
      repo,
      "config",
      "--add",
      "remote.origin.pushurl",
      "ssh://git@example.invalid/fixture.git",
    );
    const head = git(repo, "rev-parse", "HEAD");
    const bin = join(root, "bin");
    const marker = join(root, "network-attempt");
    await mkdir(bin);
    await writeFile(
      join(bin, "git"),
      `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
if (['push', 'ls-remote'].includes(args[0])) {
  require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'unexpected network');
  process.exit(42);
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
      });
      await assert.rejects(
        publisher.publishBranch({
          branch: "factory/test",
          commit: head,
          startingCommit: head,
        }),
        /GitHub access failed/,
      );
      await assert.rejects(readFile(marker), { code: "ENOENT" });
      await assert.rejects(session.gh(["pr", "view"]), /stopped/);
    } finally {
      process.env.PATH = previous;
    }
  }));

for (const transport of ["fetch", "ls-remote", "push"])
  test(`URL-specific ambient authorization cannot reach git ${transport} in a legacy repository`, () =>
    fixture(async ({ fetch, args, repo, root, state }) => {
      const session = await unattendedWriterAccess(args, {
        gh: async () => "fixture",
        stateDirectory: state,
        fetch,
      });
      git(
        repo,
        "config",
        "http.https://github.com/example/.extraHeader",
        "Authorization: synthetic-ambient",
      );
      // Exercise Git's URL matcher, rather than inspecting the injected environment alone.
      assert.equal(
        execFileSync(
          "git",
          [
            "config",
            "--get-urlmatch",
            "http.extraHeader",
            "https://github.com/example/fixture.git",
          ],
          {
            cwd: repo,
            env: { ...process.env, ...session.gitAccess.env },
            encoding: "utf8",
          },
        ).trim(),
        "Authorization: synthetic-ambient",
      );
      const bin = join(root, "bin");
      await mkdir(bin);
      const marker = join(root, "network-attempt");
      await writeFile(
        join(bin, "git"),
        `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (['fetch', 'ls-remote', 'push'].includes(args[0])) { fs.writeFileSync(${JSON.stringify(marker)}, 'unexpected network'); process.exit(42); }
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
        });
        const head = git(repo, "rev-parse", "HEAD");
        if (transport === "fetch")
          assert.throws(
            () =>
              resolveReviewComparison({
                repositoryPath: repo,
                head,
                baseBranch: "main",
                access: session.gitAccess,
              }),
            /URL-specific/,
          );
        else
          await assert.rejects(
            transport === "push"
              ? publisher.publishBranch({
                  branch: "factory/test",
                  commit: head,
                  startingCommit: head,
                })
              : publisher.remoteBranchSha({ branch: "factory/test" }),
            /URL-specific/,
          );
        await assert.rejects(readFile(marker), { code: "ENOENT" });
      } finally {
        process.env.PATH = previous;
      }
    }));

for (const transport of ["ls-remote", "push"])
  test(`rejected git ${transport} uses the designated credential and stops subsequent GitHub calls`, () =>
    fixture(async ({ fetch, args, root, repo }) => {
      const bin = join(root, "bin");
      await mkdir(bin);
      const marker = join(root, "git-rejection");
      await writeFile(
        join(bin, "git"),
        `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === ${JSON.stringify(transport)}) {
  if (args[args[0] === 'ls-remote' ? 1 : args.length - 2] !== 'https://github.com/example/fixture.git') process.exit(43);
  const env = process.env;
  const expected = 'Authorization: Basic ' + Buffer.from('x-access-token:synthetic-writer-canary').toString('base64');
  const selected = spawnSync('/usr/bin/git', ['config', '--get-urlmatch', 'http.extraHeader', 'https://github.com/example/fixture.git'], {encoding:'utf8'});
  fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({credential: selected.status === 0 && selected.stdout.trim() === expected, helper: env.GIT_CONFIG_VALUE_0, prompt: env.GIT_TERMINAL_PROMPT}));
  process.exit(42);
}
const result = spawnSync('/usr/bin/git', args, {stdio:'inherit'});
process.exit(result.status ?? 1);
`,
        { mode: 0o700 },
      );
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:${previous}`;
      try {
        let calls = 0;
        const serve = issueReadServer();
        await assert.rejects(
          main(args, {
            fetch,
            gh: async () => {
              calls++;
              const read = serve();
              assert.ok(read !== undefined, "only the issue read is expected");
              return read;
            },
            createWriters: async (options) => {
              const writers = await createImplementationWriters(options);
              const head = git(repo, "rev-parse", "HEAD");
              await assert.rejects(
                transport === "push"
                  ? writers.publication.git.publishBranch({
                      branch: "factory/test",
                      commit: head,
                      startingCommit: head,
                    })
                  : writers.publication.git.remoteBranchSha({
                      branch: "factory/test",
                    }),
                /GitHub access failed/,
              );
              assert.deepEqual(JSON.parse(await readFile(marker, "utf8")), {
                credential: true,
                helper: "",
                prompt: "0",
              });
              await assert.rejects(
                writers.tracker.createComment(1, "later report"),
                /stopped/,
              );
              assert.equal(calls, 3);
              throw new Error("verified git stop");
            },
          }),
          /verified git stop/,
        );
      } finally {
        process.env.PATH = previous;
      }
    }));
