// The designated unattended writer: its recorded identity, the stop after a rejected discussion, label, PR or
// report, and its credential kept out of the agent, checks and baseline sandboxes.
import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./cli.ts";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { mkdtemp, writeFile, rm, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createImplementationWriters } from "./gh.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { sandboxExecAvailable } from "./test-capabilities.ts";
import { fixture } from "./unattended-fixture.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

type Sandbox = NonNullable<SandcastlePhaseRunner["sandbox"]>;

test("unattended records explicit identity and blocks report calls after a discussion rejection", () =>
  fixture(async ({ args, state }) => {
    const calls = [];
    const output: unknown[] = [];
    const original = console.log;
    console.log = (line: unknown) => output.push(line);
    try {
      const code = await main(args, {
        gh: async (argv, options) => {
          assert.ok(options?.env);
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
        createPhaseRunner: async (options) => {
          assert.ok(
            !JSON.stringify(options).includes("synthetic-writer-canary")
          );
          assert.equal(
            "writerTokenFile" in options ? options.writerTokenFile : undefined,
            undefined
          );
          return {
            async run() {
              throw new Error("stop before publication");
            },
          };
        },
      });
      assert.equal(code, 1);
      const saved: unknown = JSON.parse(
        await readFile(
          join(state, "github-example-fixture-issue-1.json"),
          "utf8"
        )
      );
      assert.ok(
        typeof saved === "object" && saved !== null && "writerIdentity" in saved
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

for (const operation of ["discussion", "labels", "PR", "report"] satisfies (
  "discussion" | "labels" | "PR" | "report"
)[])
  test(`a rejected ${operation} blocks every subsequent transport including push`, () =>
    fixture(async ({ args }) => {
      let calls = 0;
      await assert.rejects(
        main(args, {
          gh: async (argv, options) => {
            calls++;
            assert.ok(options?.env);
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
    const output: unknown[] = [];
    process.env.FACTORY_WRITER_TOKEN = "synthetic-ambient-canary";
    console.log = (line: unknown) => output.push(line);
    try {
      const code = await main(args, {
        gh: async (argv, options) => {
          assert.ok(options?.env);
          assert.equal(options.env.GH_TOKEN, "synthetic-writer-canary");
          if (argv[0] === "issue")
            return JSON.stringify({
              title: "Fixture",
              body: "Work",
              comments: [],
            });
          if (argv[1] === "user") return "fixture-writer";
          if (argv.includes("POST")) {
            assert.ok(options.input !== undefined);
            const posted: unknown = JSON.parse(options.input);
            assert.ok(
              typeof posted === "object" &&
                posted !== null &&
                "body" in posted &&
                typeof posted.body === "string"
            );
            assert.match(posted.body, /explicit-credential/);
            return JSON.stringify({ id: 1 });
          }
          return "[[]]";
        },
        createPhaseRunner: async () => ({
          async run() {
            return { result: "question", questions: ["Fixture question"] };
          },
        }),
      });
      assert.equal(code, 3);
      const saved: unknown = JSON.parse(
        await readFile(
          join(state, "github-example-fixture-issue-1.json"),
          "utf8"
        )
      );
      assert.ok(
        typeof saved === "object" && saved !== null && "writerIdentity" in saved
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

test(
  "writer file and credential are inaccessible in real agent, checks and baseline sandboxes",
  {
    skip: process.platform !== "darwin" || !sandboxExecAvailable(),
    timeout: 60000,
  },
  () =>
    fixture(async ({ root, repo, file }) => {
      const privateProxies = await mkdtemp(join(root, ".factory-push-hooks-"));
      const proxy = join(privateProxies, "pre-push");
      await writeFile(proxy, "#!/bin/sh\nexit 0\n", {
        mode: 0o700,
        flag: "wx",
      });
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
      const probe = `node -e 'const fs=require("node:fs"); if (["GH_TOKEN","GITHUB_TOKEN","GH_ENTERPRISE_TOKEN","GITHUB_ENTERPRISE_TOKEN","FACTORY_WRITER_TOKEN"].some(k=>process.env[k])) process.exit(10); for(const path of [${JSON.stringify(file)},${JSON.stringify(proxy)}]) { try { fs.readFileSync(path); process.exit(11); } catch(e) { if(!["EACCES","EPERM"].includes(e.code)) process.exit(12); } } try { fs.writeFileSync(${JSON.stringify(proxy)}, "spoof"); process.exit(13); } catch(e) { if(!["EACCES","EPERM"].includes(e.code)) process.exit(14); }'`;
      try {
        await runner.open(undefined, head);
        assert.ok(runner.sandbox && runner.taskSandboxes);
        assert.equal((await runner.sandbox.exec(probe)).exitCode, 0);
        await runner.taskSandboxes.withChecks(async (sandbox: Sandbox) =>
          assert.equal((await sandbox.exec(probe)).exitCode, 0)
        );
        await runner.taskSandboxes.withBaselineChecks(
          head,
          async (sandbox: Sandbox) =>
            assert.equal((await sandbox.exec(probe)).exitCode, 0)
        );
      } finally {
        await runner.close();
        await rm(privateProxies, { recursive: true, force: true });
      }
    })
);
