import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./cli.mjs";
import "./test-git-env.mjs";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  writeFile,
  rm,
  chmod,
  mkdir,
  symlink,
  readFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createImplementationWriters } from "./gh.mjs";
import { SandcastlePhaseRunner } from "./sandcastle-runner.mjs";
import { sandboxExecAvailable } from "./test-capabilities.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
async function fixture(body) {
  const root = await mkdtemp(join(homedir(), ".factory-writer-test-"));
  try {
    const repo = join(root, "source");
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "test@example.invalid");
    git(repo, "config", "user.name", "Test");
    git(
      repo,
      "remote",
      "add",
      "origin",
      "https://github.com/example/fixture.git"
    );
    await writeFile(
      join(repo, ".factory.json"),
      JSON.stringify({ checks: ["true"] })
    );
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "seed");
    const file = join(root, "writer");
    await writeFile(file, "synthetic-writer-canary\n", { mode: 0o600 });
    const state = join(root, "state");
    const args = [
      "run",
      "--repo",
      repo,
      "--issue",
      "1",
      "--state-dir",
      state,
      "--unattended",
      "--writer-token-file",
      file,
    ];
    await body({ root, repo, file, state, args });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("unattended refuses a missing credential before initial issue access", async () => {
  let calls = 0;
  await assert.rejects(
    main(["run", "--issue", "1", "--repo", ".", "--unattended"], {
      fetchIssue: async () => {
        calls++;
      },
      createWriters: async () => {
        calls++;
      },
    }),
    /--writer-token-file/
  );
  assert.equal(calls, 0);
});

test("invalid token files cause zero GitHub accesses for all execution commands", () =>
  fixture(async ({ root, file, args }) => {
    const absent = join(root, "absent");
    const link = join(root, "link");
    await symlink(file, link);
    const directory = join(root, "directory");
    await mkdir(directory, { mode: 0o700 });
    for (const [path, contents, mode] of [
      [absent],
      [link],
      [directory],
      [file, "", 0o600],
      [file, "a b", 0o600],
      [file, "test", 0o644],
      [file, "test", 0o000],
    ]) {
      if (contents !== undefined) {
        await writeFile(file, contents);
        await chmod(file, mode);
      }
      for (const command of ["run", "explore", "review"]) {
        let calls = 0;
        const argv = [...args];
        argv[0] = command;
        argv[argv.indexOf("--writer-token-file") + 1] = path;
        await assert.rejects(
          main(argv, {
            gh: async () => {
              calls++;
              throw new Error("must not call");
            },
          })
        );
        assert.equal(calls, 0);
      }
      await chmod(file, 0o600);
    }
  }));

test("initial read and identity rejection stop before any further GitHub access", () =>
  fixture(async ({ args }) => {
    for (const rejectAt of [1, 2]) {
      let calls = 0;
      await assert.rejects(
        main(args, {
          gh: async (_args, options) => {
            assert.equal(options.env.GH_TOKEN, "synthetic-writer-canary");
            assert.equal(options.env.GITHUB_TOKEN, "");
            if (++calls === rejectAt)
              throw new Error("rejected synthetic-writer-canary");
            return JSON.stringify({
              title: "Fixture",
              body: "Work",
              comments: [],
            });
          },
        }),
        /GitHub access failed/
      );
      assert.equal(calls, rejectAt);
    }
  }));

test("unattended records explicit identity and blocks report calls after a discussion rejection", () =>
  fixture(async ({ args, state }) => {
    const calls = [];
    const output = [];
    const original = console.log;
    console.log = (line) => output.push(line);
    try {
      const code = await main(args, {
        gh: async (argv, options) => {
          assert.equal(options.env.GH_TOKEN, "synthetic-writer-canary");
          calls.push(argv);
          if (argv[0] === "issue")
            return JSON.stringify({
              title: "Fixture",
              body: "Work",
              comments: [],
            });
          if (argv[1] === "user") return "fixture-writer";
          throw new Error("rejected");
        },
        createPhaseRunner: (options) => {
          assert.ok(
            !JSON.stringify(options).includes("synthetic-writer-canary")
          );
          assert.equal(options.writerTokenFile, undefined);
          return {
            async run() {
              throw new Error("stop before publication");
            },
          };
        },
      });
      assert.equal(code, 1);
      const saved = JSON.parse(
        await readFile(
          join(state, "github-example-fixture-issue-1.json"),
          "utf8"
        )
      );
      assert.deepEqual(saved.writerIdentity, {
        mode: "explicit-credential",
        login: "fixture-writer",
      });
      assert.equal(calls.length, 3); // report comment-list rejected; no POST or cleanup GitHub calls
      assert.ok(!JSON.stringify(saved).includes("synthetic-writer-canary"));
      assert.ok(!output.join("").includes("synthetic-writer-canary"));
    } finally {
      console.log = original;
    }
  }));

for (const operation of ["discussion", "labels", "PR", "report"])
  test(`a rejected ${operation} blocks every subsequent transport including push`, () =>
    fixture(async ({ args }) => {
      let calls = 0;
      await assert.rejects(
        main(args, {
          gh: async (argv, options) => {
            calls++;
            assert.equal(options.env.GH_TOKEN, "synthetic-writer-canary");
            if (argv[0] === "issue")
              return JSON.stringify({
                title: "Fixture",
                body: "Work",
                comments: [],
              });
            if (argv[1] === "user") return "fixture-writer";
            throw new Error("rejected");
          },
          createWriters: async (options) => {
            const writers = await createImplementationWriters(options);
            const attempt = {
              discussion: () => writers.discussionReader(),
              labels: () =>
                writers.tracker.readIssueLabels({
                  repo: "example/fixture",
                  issue: 1,
                }),
              PR: () => writers.tracker.getPullRequest({ number: 1 }),
              report: () => writers.tracker.createComment(1, "report"),
            }[operation];
            await assert.rejects(attempt(), /GitHub access failed/);
            const stoppedAt = calls;
            await assert.rejects(
              writers.tracker.createComment(1, "later report"),
              /stopped/
            );
            await assert.rejects(
              writers.tracker.removeIssueLabel({
                repo: "example/fixture",
                issue: 1,
                label: "agent:in-progress",
              }),
              /stopped/
            );
            await assert.rejects(
              writers.publication.git.remoteBranchSha({
                branch: "factory/test",
              }),
              /stopped/
            );
            await assert.rejects(
              writers.publication.git.publishBranch({
                branch: "factory/test",
                commit: "x",
                startingCommit: "x",
              })
            );
            assert.equal(calls, stoppedAt);
            throw new Error("verified stop");
          },
        }),
        /verified stop/
      );
      assert.equal(calls, 3);
    }));

test("unattended treats a blank writer login as rejection without retry", () =>
  fixture(async ({ args }) => {
    let calls = 0;
    await assert.rejects(
      main(args, {
        gh: async (argv) => {
          calls++;
          return argv[0] === "issue"
            ? JSON.stringify({ title: "Fixture", body: "Work", comments: [] })
            : "";
        },
      }),
      /GitHub access failed/
    );
    assert.equal(calls, 2);
  }));

test("an unattended question records and reports only the designated writer despite ambient credentials", () =>
  fixture(async ({ args, state }) => {
    const previous = process.env.FACTORY_WRITER_TOKEN;
    const log = console.log;
    const output = [];
    process.env.FACTORY_WRITER_TOKEN = "synthetic-ambient-canary";
    console.log = (line) => output.push(line);
    try {
      const code = await main(args, {
        gh: async (argv, options) => {
          assert.equal(options.env.GH_TOKEN, "synthetic-writer-canary");
          if (argv[0] === "issue")
            return JSON.stringify({
              title: "Fixture",
              body: "Work",
              comments: [],
            });
          if (argv[1] === "user") return "fixture-writer";
          if (argv.includes("POST")) {
            assert.match(JSON.parse(options.input).body, /explicit-credential/);
            return JSON.stringify({ id: 1 });
          }
          return "[[]]";
        },
        createPhaseRunner: () => ({
          async run() {
            return { result: "question", questions: ["Fixture question"] };
          },
        }),
      });
      assert.equal(code, 3);
      const saved = JSON.parse(
        await readFile(
          join(state, "github-example-fixture-issue-1.json"),
          "utf8"
        )
      );
      assert.deepEqual(saved.writerIdentity, {
        mode: "explicit-credential",
        login: "fixture-writer",
      });
      assert.ok(!output.join("").includes("synthetic-writer-canary"));
    } finally {
      console.log = log;
      if (previous === undefined) delete process.env.FACTORY_WRITER_TOKEN;
      else process.env.FACTORY_WRITER_TOKEN = previous;
    }
  }));

for (const transport of ["ls-remote", "push"])
  test(`rejected git ${transport} uses the designated credential and stops subsequent GitHub calls`, () =>
    fixture(async ({ args, root, repo }) => {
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
  const env = process.env;
  const expected = 'Authorization: Basic ' + Buffer.from('x-access-token:synthetic-writer-canary').toString('base64');
  fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({credential: env.GIT_CONFIG_VALUE_2 === expected, helper: env.GIT_CONFIG_VALUE_0, prompt: env.GIT_TERMINAL_PROMPT}));
  process.exit(42);
}
const result = spawnSync('/usr/bin/git', args, {stdio:'inherit'});
process.exit(result.status ?? 1);
`,
        { mode: 0o700 }
      );
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:${previous}`;
      try {
        let calls = 0;
        await assert.rejects(
          main(args, {
            gh: async (argv) => {
              calls++;
              return argv[0] === "issue"
                ? JSON.stringify({
                    title: "Fixture",
                    body: "Work",
                    comments: [],
                  })
                : "fixture-writer";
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
                /GitHub access failed/
              );
              assert.deepEqual(JSON.parse(await readFile(marker, "utf8")), {
                credential: true,
                helper: "",
                prompt: "0",
              });
              await assert.rejects(
                writers.tracker.createComment(1, "later report"),
                /stopped/
              );
              assert.equal(calls, 2);
              throw new Error("verified git stop");
            },
          }),
          /verified git stop/
        );
      } finally {
        process.env.PATH = previous;
      }
    }));

test(
  "writer file and credential are inaccessible in real agent, checks and baseline sandboxes",
  {
    skip: process.platform !== "darwin" || !sandboxExecAvailable(),
    timeout: 60000,
  },
  () =>
    fixture(async ({ root, repo, file }) => {
      const codexHome = join(root, "codex");
      await mkdir(codexHome, { mode: 0o700 });
      await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
      const head = git(repo, "rev-parse", "HEAD");
      const runner = new SandcastlePhaseRunner({
        task: { id: "writer-boundary", request: "Fixture", input: { head } },
        repositoryPath: repo,
        branch: "factory/writer-boundary",
        model: "fixture",
        codexHome,
        checks: ["true"],
        runtimeDirectory: join(root, "runtime"),
        cacheDirectory: join(root, "cache"),
        diagnosticsDirectory: join(root, "diagnostics"),
      });
      const probe = `node -e 'const fs=require("node:fs"); if (["GH_TOKEN","GITHUB_TOKEN","GH_ENTERPRISE_TOKEN","GITHUB_ENTERPRISE_TOKEN","FACTORY_WRITER_TOKEN"].some(k=>process.env[k])) process.exit(10); try { fs.readFileSync(${JSON.stringify(file)}); process.exit(11); } catch(e) { if(!["EACCES","EPERM"].includes(e.code)) process.exit(12); }'`;
      try {
        await runner.open(undefined, head);
        assert.equal((await runner.sandbox.exec(probe)).exitCode, 0);
        await runner.taskSandboxes.withChecks(async (sandbox) =>
          assert.equal((await sandbox.exec(probe)).exitCode, 0)
        );
        await runner.taskSandboxes.withBaselineChecks(head, async (sandbox) =>
          assert.equal((await sandbox.exec(probe)).exitCode, 0)
        );
      } finally {
        await runner.close();
      }
    })
);
