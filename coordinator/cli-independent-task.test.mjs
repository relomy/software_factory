// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.mjs";
import { createGitPublisher } from "./publication.mjs";
import { createIssueReporter } from "./report.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function withSource(body) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-cli-independent-task-"))
  );
  try {
    const source = join(root, "source");
    git(root, "init", "-q", "-b", "main", source);
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    await writeFile(
      join(source, ".factory.json"),
      JSON.stringify({ checks: ["true"], setup: ["true"] })
    );
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const head = git(source, "rev-parse", "HEAD");
    const taskPath = join(root, "task.json");
    await writeFile(
      taskPath,
      JSON.stringify({ id: "task-one", request: "Do it.", input: { head } })
    );
    const stateDir = join(root, "state");
    await body({
      root,
      source,
      taskPath,
      stateDir,
      args: (...extra) => [
        "run",
        "--task",
        taskPath,
        "--repo",
        source,
        "--state-dir",
        stateDir,
        "--runner",
        "sandcastle",
        "--model",
        "m",
        "--codex-home",
        join(root, "codex"),
        "--branch",
        "factory/task-one",
        ...extra,
      ],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function quiet(args, deps) {
  const log = console.log;
  const error = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return await main(args, deps);
  } finally {
    console.log = log;
    console.error = error;
  }
}

// A phase runner that records the context each phase was given.
function runners(handlers = {}) {
  const phases = [];
  return {
    phases,
    createPhaseRunner: () => ({
      async run(phase, context) {
        phases.push({ phase, context });
        if (handlers[phase]) return handlers[phase](context);

        if (phase === "implementation")
          return { result: "implemented", head: context.currentHead };
        if (phase === "checks") return { result: "passed" };
        return { result: "approved", reviewedHead: context.currentHead };
      },
    }),
  };
}

const readState = async (stateDir) =>
  JSON.parse(await readFile(join(stateDir, "task-one.json"), "utf8"));

test("a new task-file run roots every phase in its run repository, never the source", () =>
  withSource(async ({ source, stateDir, args, root }) => {
    const recorded = runners();
    const code = await quiet(args(), {
      createPhaseRunner: recorded.createPhaseRunner,
    });
    assert.equal(code, 0);
    assert.deepEqual(
      [...new Set(recorded.phases.map(({ phase }) => phase))],
      ["implementation", "checks", "review"]
    );
    const repositoryPath = join(
      root,
      "state",
      "runtime",
      "task-one",
      "repository"
    );
    for (const { context } of recorded.phases) {
      assert.equal(context.runRepository.repositoryPath, repositoryPath);
      assert.notEqual(context.runRepository.repositoryPath, source);
    }
    assert.equal(
      (await readState(stateDir)).runRepository.status,
      "initialized"
    );
  }));

test("an Implement request retries a rejected push and reconciles lost responses at the retained commit", () =>
  withSource(async ({ source, stateDir, root }) => {
    git(source, "remote", "add", "origin", "https://github.com/owner/repo.git");
    const remote = join(root, "remote.git");
    git(root, "init", "--bare", "-q", remote);
    const rejection = join(remote, "hooks", "pre-receive");
    await writeFile(rejection, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    git(source, "remote", "add", "fixture", remote);
    const args = [
      "run",
      "--issue",
      "29",
      "--repo",
      source,
      "--runner",
      "sandcastle",
      "--model",
      "m",
      "--codex-home",
      join(root, "codex"),
      "--state-dir",
      stateDir,
      "--recover-publication",
    ];
    const phases = [];
    const comments = [];
    let head;
    let pullRequest;
    let failChecks = false;
    let reportResponseLost = true;
    const gitPublisher = createGitPublisher({
      repositoryPath: source,
      remote: "fixture",
    });
    const publication = {
      git: {
        ...gitPublisher,
        async publishBranch(input) {
          try {
            await gitPublisher.publishBranch(input);
          } catch (error) {
            assert.match(error.stderr, /pre-receive hook declined/u);
            throw new Error("rejected push: private diagnostic", {
              cause: error,
            });
          }
          throw new Error("push response lost");
        },
      },
      tracker: {
        findPullRequest: async () => pullRequest,
        async createDraftPullRequest() {
          assert.equal(pullRequest, undefined);
          pullRequest = {
            number: 3,
            draft: true,
            state: "open",
            head,
            baseBranch: "main",
          };
          throw new Error("draft response lost");
        },
      },
    };
    const reporter = createIssueReporter({
      allowGhFallback: true,
      client: {
        listComments: async () => comments,
        async createComment(_issue, body) {
          const comment = { id: 1, body };
          comments.push(comment);
          throw new Error("report creation response lost");
        },
        async updateComment(_issue, id, body) {
          assert.equal(id, 1);
          comments[0].body = body;
          if (body.includes("Publication recovered") && reportResponseLost) {
            reportResponseLost = false;
            throw new Error("report update response lost");
          }
          return comments[0];
        },
      },
    });
    const dependencies = {
      createWriters: () => ({ publication, report: { reporter, issue: 29 } }),
      fetchIssue: async () => {
        assert.equal(head, undefined, "recovery uses saved issue input");
        return { title: "Improve behavior", body: "Do it." };
      },
      createPhaseRunner: (
        options,
        _task,
        _directory,
        checks,
        setup,
        runnerContext
      ) => {
        assert.deepEqual(checks, ["true"]);
        assert.deepEqual(setup, ["true"]);
        assert.deepEqual(options.modelSelection, {
          provider: "codex",
          model: "m",
        });
        assert.equal(runnerContext.checksOnly, head !== undefined);
        return {
          async run(phase, context) {
            phases.push(phase);
            if (phase === "implementation") {
              const { repositoryPath, taskRef } = context.runRepository;
              git(
                repositoryPath,
                "config",
                "user.email",
                "factory@example.invalid"
              );
              git(repositoryPath, "config", "user.name", "Factory Test");
              git(
                repositoryPath,
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "implementation"
              );
              head = git(repositoryPath, "rev-parse", "HEAD");
              git(repositoryPath, "update-ref", taskRef, head);
              return {
                result: "implemented",
                head,
                prTitle: "feat: do it",
                prBody:
                  "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
              };
            }
            assert.equal(phase, "checks");
            assert.equal(context.head, head);
            return failChecks
              ? { result: "failed", findings: ["check-01 failed"] }
              : { result: "passed" };
          },
        };
      },
    };
    const saved = async () =>
      JSON.parse(
        await readFile(
          join(stateDir, "github-owner-repo-issue-29.json"),
          "utf8"
        )
      );
    assert.equal(await quiet(args, dependencies), 1);
    const original = await saved();
    const intent = original.events.find(
      (event) => event.type === "publication-started"
    );
    assert.equal(
      await gitPublisher.remoteBranchSha({ branch: intent.branch }),
      null
    );
    assert.match(original.error, /private diagnostic/u);
    assert.doesNotMatch(comments[0].body, /private diagnostic/u);
    assert.match(comments[0].body, /Actions job summary/u);
    assert.equal(
      git(
        original.runRepository.repositoryPath,
        "rev-parse",
        intent.retainedRef
      ),
      head
    );
    git(source, "commit", "-q", "--allow-empty", "-m", "advance main");
    const { repositoryPath, taskRef } = original.runRepository;
    git(repositoryPath, "update-ref", "-d", taskRef, head);
    await rm(rejection);
    const recoveryArgs = args.map((arg) => (arg === "m" ? "new-model" : arg));
    recoveryArgs.push("--provider", "claude");

    failChecks = true;
    assert.equal(await quiet(recoveryArgs, dependencies), 2);
    assert.equal(git(repositoryPath, "rev-parse", taskRef), head);
    assert.equal(
      await gitPublisher.remoteBranchSha({ branch: intent.branch }),
      null
    );
    assert.equal(pullRequest, undefined);
    failChecks = false;
    assert.equal(await quiet(recoveryArgs, dependencies), 1);
    assert.equal((await saved()).publication, undefined);
    assert.equal(
      await gitPublisher.remoteBranchSha({ branch: intent.branch }),
      head
    );
    assert.equal(await quiet(recoveryArgs, dependencies), 1);
    assert.equal((await saved()).publication, undefined);
    assert.equal(await quiet(recoveryArgs, dependencies), 1);
    assert.equal((await saved()).publication.pullRequest.number, 3);
    assert.equal(await quiet(recoveryArgs, dependencies), 0);
    const recovered = await saved();
    assert.equal(recovered.publication.commit, head);
    assert.equal(recovered.report.status, "updated");
    assert.equal(recovered.startingCommit, original.startingCommit);
    assert.deepEqual(recovered.executionConfig, original.executionConfig);
    assert.equal(comments.length, 1);
    assert.ok(
      recovered.reportHistory.some((entry) => entry.status === "failed")
    );
    assert.deepEqual(phases, [
      "implementation",
      "checks",
      "checks",
      "checks",
      "checks",
      "checks",
      "checks",
    ]);
    await assert.rejects(
      quiet(args, dependencies),
      /no eligible unfinished implementation publication/
    );
  }));
