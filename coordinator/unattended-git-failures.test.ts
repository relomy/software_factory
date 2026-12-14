// Unattended git transport failures: safe failure metadata, and real HTTP 401 and 302 without helpers or retries.
import assert from "node:assert/strict";
import test from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { createServer } from "node:http";
import { writeFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createGitPublisher } from "./publication.ts";
import { fixture, unattendedWriterAccess } from "./unattended-fixture.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

for (const [operation, termination, category, exit] of [
  ["ls-remote", "process.exit(7)", "process-exit", 7],
  ["push", "process.exit(7)", "process-exit", 7],
  [
    "push",
    "process.kill(process.pid, 'SIGTERM')",
    "command-failure",
    "unknown",
  ],
] satisfies [string, string, string, number | string][])
  test(`unattended git ${operation} ${category} retains safe failure metadata and stops later access`, () =>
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
      const commit = git(repo, "rev-parse", "HEAD");
      const bin = join(root, "bin");
      const marker = join(root, "transport-count");
      const diagnosticsDirectory = join(state, "diagnostics", "push-test");
      await mkdir(bin);
      await writeFile(
        join(bin, "git"),
        `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
if (['push', 'ls-remote'].includes(args[0])) {
  require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'called\\n');
  console.error('Authorization: Bearer synthetic-writer-canary https://user:password@github.com/diagnostic-canary /Users/diagnostic-canary/operator');
  console.error('Authorization: Bearer synthetic-writer-canary\\nhttps://user:password@github.com/diagnostic-canary /Users/diagnostic-canary/operator');
  console.log(process.env.GIT_CONFIG_VALUE_2 + ' diagnostic-canary stdout');
  ${termination};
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
          diagnosticsDirectory,
        });
        const invoke = () =>
          operation === "push"
            ? publisher.publishBranch({
                branch: "factory/diagnostic-canary-branch",
                commit,
                startingCommit: commit,
              })
            : publisher.remoteBranchSha({
                branch: "factory/diagnostic-canary-branch",
              });
        await assert.rejects(invoke(), (error: Error) => {
          assert.equal(
            error.message,
            `Unattended GitHub access failed (git ${operation}; category=${category}; exit=${exit}${operation === "push" ? `; pre-push=absent; hook-exit=unknown; hook-signal=unknown; push-output=${join(diagnosticsDirectory, "push-output-tail.log")}` : ""}); no further GitHub calls permitted`,
          );
          assert.equal(session.gitAccess.signal.reason, error);
          assert.equal(error.cause, undefined);
          assert.deepEqual<string[]>(Object.keys(error), []);
          assert.doesNotMatch(
            error.stack + JSON.stringify(error),
            /synthetic|Authorization|Bearer|password|diagnostic-canary|Basic/,
          );
          return true;
        });
        if (operation === "push") {
          const output = await readFile(
            join(diagnosticsDirectory, "push-output-tail.log"),
            "utf8",
          );
          assert.match(output, /Authorization: \[REDACTED\]/u);
          assert.match(output, /https:\/\/\[REDACTED\]@github\.com/u);
          assert.doesNotMatch(output, /synthetic|password|Bearer/u);
        }
        await assert.rejects(session.gh(["pr", "view"]), /stopped/);
        await assert.rejects(invoke(), /stopped/);
        assert.equal(calls, 0);
        assert.equal(await readFile(marker, "utf8"), "called\n");
      } finally {
        process.env.PATH = previous;
      }
    }));

for (const status of [401, 302])
  test(`real HTTP ${status} never invokes an inherited helper or retries`, () =>
    fixture(async ({ fetch, args, root, repo, state }) => {
      const requests: (string | undefined)[] = [];
      const server = createServer((request, response) => {
        requests.push(request.headers.authorization);
        response.writeHead(
          status,
          status === 401
            ? { "WWW-Authenticate": 'Basic realm="fixture"' }
            : { Location: `${local}redirected` },
        );
        response.end();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      assert.ok(typeof address === "object" && address !== null);
      const local = `http://127.0.0.1:${address.port}/`;
      const helper = join(root, "helper");
      const marker = join(root, "helper-used");
      await writeFile(
        helper,
        `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(marker)}, 'called');\nprocess.stdout.write('username=ambient\\npassword=synthetic-ambient\\n');\n`,
        { mode: 0o700 },
      );
      const bin = join(root, "bin");
      await mkdir(bin);
      // Translate only the approved destination and its header scope to loopback. Git's
      // HTTP transport, config precedence, helper invocation and 401 handling remain real.
      await writeFile(
        join(bin, "git"),
        `#!${process.execPath}
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
if (['push', 'ls-remote'].includes(args[0])) {
  for (let i = 0; i < args.length; i++) if (args[i] === 'origin') args[i] = 'https://github.com/example/fixture.git';
  for (let i = 0; i < args.length; i++) args[i] = args[i].replace('https://github.com/', ${JSON.stringify(local)});
  process.env.GIT_CONFIG_KEY_2 = 'http.' + ${JSON.stringify(local)} + '.extraHeader';
}
process.exit(spawnSync('/usr/bin/git', args, {stdio:'inherit'}).status ?? 1);
`,
        { mode: 0o700 },
      );
      const previous = {
        PATH: process.env.PATH,
        GIT_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS,
      };
      try {
        const session = await unattendedWriterAccess(args, {
          gh: async () => "fixture",
          stateDirectory: state,
          fetch,
        });
        process.env.PATH = `${bin}:${previous.PATH}`;
        process.env.GIT_CONFIG_PARAMETERS = `'credential.helper=${helper}'`;
        const publisher = createGitPublisher({
          secrets: () => [],
          repositoryPath: repo,
          access: session.gitAccess,
        });
        await assert.rejects(
          publisher.remoteBranchSha({ branch: "factory/test" }),
          /GitHub access failed/,
        );
        assert.deepEqual(requests, [
          "Basic " +
            Buffer.from("x-access-token:synthetic-writer-canary").toString(
              "base64",
            ),
        ]);
        await assert.rejects(readFile(marker), { code: "ENOENT" });
        await assert.rejects(session.gh(["pr", "view"]), /stopped/);
        await assert.rejects(
          publisher.remoteBranchSha({ branch: "factory/test" }),
          /stopped/,
        );
        assert.equal(requests.length, 1);
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        await new Promise((resolve) => server.close(resolve));
      }
    }));
