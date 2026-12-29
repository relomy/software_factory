import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import type { RunnerArguments } from "./cli-config-fixtures.ts";
import { quiet, withSource } from "./cli-independent-task-fixtures.ts";
import type { RunContext } from "./cli-independent-task-fixtures.ts";
import { createGitPublisher } from "./publication.ts";
import { createIssueReporter } from "./report.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import {
  arrayAt,
  readJson,
  valueAt,
} from "../scripts/test-support/json-reader.ts";

test("an Implement request retries a rejected push and reconciles lost responses at the retained commit", () =>
  withSource(async ({ source, stateDir, root }) => {
    git(source, "remote", "add", "origin", "https://github.com/owner/repo.git");
    const remote = join(root, "remote.git");
    createScratchRepo(remote, { bare: true });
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
    const phases: string[] = [];
    const comments: { id: number; body: string }[] = [];
    let head: string | undefined;
    let pullRequest: object | undefined;
    let failChecks = false;
    let reportResponseLost = true;
    const gitPublisher = createGitPublisher({
      secrets: () => [],
      repositoryPath: source,
      remote: "fixture",
      repo: undefined,
      env: undefined,
      access: undefined,
      diagnosticsDirectory: undefined,
    });
    const publication = {
      git: {
        ...gitPublisher,
        async publishBranch(
          input: Parameters<typeof gitPublisher.publishBranch>[0],
        ) {
          try {
            await gitPublisher.publishBranch(input);
          } catch (error) {
            assert.match(
              (error as Error).message,
              /pre-receive hook declined/u,
            );
            throw new Error("rejected push: private diagnostic", {
              cause: error,
            });
          }
          throw new Error("push response lost");
        },
      },
      tracker: {
        lockConversation: async () => "locked" as const,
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
      session: fakeWriterSession({ mode: "gh-fallback" }),
      client: {
        listComments: async () => comments,
        async createComment(_issue: number, body: string) {
          const comment = { id: 1, body };
          comments.push(comment);
          throw new Error("report creation response lost");
        },
        async updateComment(_issue: number, id: number, body: string) {
          assert.equal(id, 1);
          comments[0]!.body = body;
          if (body.includes("Publication recovered") && reportResponseLost) {
            reportResponseLost = false;
            throw new Error("report update response lost");
          }
          return comments[0];
        },
      },
    });
    const dependencies = {
      createWriters: async () => ({
        tracker: publication.tracker,
        publication,
        report: { reporter, issue: 29 },
      }),
      fetchIssue: async () => {
        assert.equal(head, undefined, "recovery uses saved issue input");
        return { title: "Improve behavior", body: "Do it." };
      },
      createPhaseRunner: async (
        options: RunnerArguments[0],
        _task: RunnerArguments[1],
        _directory: RunnerArguments[2],
        checks: RunnerArguments[3],
        setup: RunnerArguments[4],
        runnerContext: { checksOnly?: boolean } | undefined,
      ) => {
        assert.deepEqual(checks, ["true"]);
        assert.deepEqual(setup, ["true"]);
        assert.deepEqual(options.modelSelection, {
          provider: "codex",
          model: "m",
        });
        assert.equal(runnerContext!.checksOnly, head !== undefined);
        return {
          async run(phase: string, context: RunContext) {
            phases.push(phase);
            if (phase === "implementation") {
              const { repositoryPath, taskRef } = context.runRepository;
              git(
                repositoryPath,
                "config",
                "user.email",
                "factory@example.invalid",
              );
              git(repositoryPath, "config", "user.name", "Factory Test");
              git(
                repositoryPath,
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "implementation",
              );
              head = git(repositoryPath, "rev-parse", "HEAD");
              git(repositoryPath, "update-ref", taskRef, head);
              return {
                result: "implemented",
                head,
                prTitle: "feat: do it",
                prSummary: "Change\n\n```text\nsave\n```",
                prEvidence: "Before and after",
                prMergeDanger: "Door and scope",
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
    const saved = async (): Promise<unknown> =>
      readJson(
        await readFile(
          join(stateDir, "github-owner-repo-issue-29.json"),
          "utf8",
        ),
      );
    assert.equal(await quiet(args, dependencies), 1);
    const original = await saved();
    const intent = arrayAt(original, "events").find(
      (event) => valueAt(event, "type") === "publication-started",
    );
    const branch = String(valueAt(intent, "branch"));
    assert.equal(
      await gitPublisher.remoteBranchSha({
        branch,
        recovery: undefined,
        runRepository: undefined,
      }),
      null,
    );
    assert.match(String(valueAt(original, "error")), /private diagnostic/u);
    assert.doesNotMatch(comments[0]!.body, /private diagnostic/u);
    assert.match(comments[0]!.body, /Actions job summary/u);
    assert.equal(
      git(
        String(valueAt(original, "runRepository", "repositoryPath")),
        "rev-parse",
        String(valueAt(intent, "retainedRef")),
      ),
      head,
    );
    git(source, "commit", "-q", "--allow-empty", "-m", "advance main");
    const repositoryPath = String(
      valueAt(original, "runRepository", "repositoryPath"),
    );
    const taskRef = String(valueAt(original, "runRepository", "taskRef"));
    git(repositoryPath, "update-ref", "-d", taskRef, head!);
    await rm(rejection);
    const recoveryArgs = args.map((arg) => (arg === "m" ? "new-model" : arg));
    recoveryArgs.push("--provider", "claude");

    failChecks = true;
    assert.equal(await quiet(recoveryArgs, dependencies), 2);
    assert.equal(git(repositoryPath, "rev-parse", taskRef), head);
    assert.equal(
      await gitPublisher.remoteBranchSha({
        branch,
        recovery: undefined,
        runRepository: undefined,
      }),
      null,
    );
    assert.equal(pullRequest, undefined);
    failChecks = false;
    assert.equal(await quiet(recoveryArgs, dependencies), 1);
    assert.equal(valueAt(await saved(), "publication"), undefined);
    assert.equal(
      await gitPublisher.remoteBranchSha({
        branch,
        recovery: undefined,
        runRepository: undefined,
      }),
      head,
    );
    assert.equal(await quiet(recoveryArgs, dependencies), 1);
    assert.equal(valueAt(await saved(), "publication"), undefined);
    assert.equal(await quiet(recoveryArgs, dependencies), 1);
    assert.equal(
      valueAt(await saved(), "publication", "pullRequest", "number"),
      3,
    );
    assert.equal(await quiet(recoveryArgs, dependencies), 0);
    const recovered = await saved();
    assert.equal(valueAt(recovered, "publication", "commit"), head);
    assert.equal(valueAt(recovered, "report", "status"), "updated");
    assert.equal(
      valueAt(recovered, "startingCommit"),
      valueAt(original, "startingCommit"),
    );
    assert.deepEqual(
      valueAt(recovered, "executionConfig"),
      valueAt(original, "executionConfig"),
    );
    assert.equal(comments.length, 1);
    assert.ok(
      arrayAt(recovered, "reportHistory").some(
        (entry) => valueAt(entry, "status") === "failed",
      ),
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
      /no eligible unfinished implementation publication/,
    );
  }));
