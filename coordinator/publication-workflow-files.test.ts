// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { directPushPublisher } from "./direct-push-fixture.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { createGitPublisher } from "./publication.ts";
import {
  coordinatorIdentity,
  environment,
  fakeTracker,
  runner,
  task,
  type Call,
} from "./publication-fixtures.ts";
import { workflowPaths } from "./workflow-files-need-human.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

async function workflowFiles(
  publisher: ReturnType<typeof createGitPublisher>,
  range: { startingCommit: string; commit: string },
) {
  const changed = await publisher.changedFiles(range);
  return workflowPaths(changed.map((file) => file.path));
}

test("workflow path detection includes additions, modifications, deletions and renames in or out but ignores other paths", () =>
  environment(async ({ work }) => {
    const publisher = createGitPublisher({
      secrets: () => [],
      repositoryPath: work,
    });
    const startingCommit = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "task");
    await mkdir(join(work, ".github", "workflows"), { recursive: true });
    await writeFile(join(work, ".github", "workflows", "ci.yml"), "name: ci\n");
    git(work, "add", "-f", ".github/workflows/ci.yml");
    git(work, "commit", "-q", "-m", "add workflow");
    const added = git(work, "rev-parse", "HEAD");
    assert.deepEqual(
      await workflowFiles(publisher, { startingCommit, commit: added }),
      [".github/workflows/ci.yml"],
    );

    await writeFile(
      join(work, ".github", "workflows", "ci.yml"),
      "name: changed\n",
    );
    git(work, "add", "-f", ".github/workflows/ci.yml");
    git(work, "commit", "-q", "-m", "modify workflow");
    const modified = git(work, "rev-parse", "HEAD");
    assert.deepEqual(
      await workflowFiles(publisher, {
        startingCommit,
        commit: modified,
      }),
      [".github/workflows/ci.yml"],
    );

    git(work, "rm", "-q", ".github/workflows/ci.yml");
    git(work, "commit", "-q", "-m", "delete workflow");
    const deleted = git(work, "rev-parse", "HEAD");
    assert.deepEqual(
      await workflowFiles(publisher, { startingCommit, commit: deleted }),
      [".github/workflows/ci.yml"],
    );

    git(work, "checkout", "-q", "-b", "rename-task", added);
    git(work, "mv", ".github/workflows/ci.yml", "moved.yml");
    git(work, "commit", "-q", "-m", "move workflow outside directory");
    assert.deepEqual(
      await workflowFiles(publisher, {
        startingCommit: added,
        commit: git(work, "rev-parse", "HEAD"),
      }),
      [".github/workflows/ci.yml"],
    );

    git(work, "checkout", "-q", "-b", "rename-in-task", startingCommit);
    await writeFile(join(work, "deploy.yml"), "name: deploy\n");
    git(work, "add", "-f", "deploy.yml");
    git(work, "commit", "-q", "-m", "add file outside workflows");
    const outsideOnly = git(work, "rev-parse", "HEAD");
    await mkdir(join(work, ".github", "workflows"), { recursive: true });
    git(work, "mv", "deploy.yml", ".github/workflows/deploy.yml");
    git(work, "commit", "-q", "-m", "move file into workflows");
    assert.deepEqual(
      await workflowFiles(publisher, {
        startingCommit: outsideOnly,
        commit: git(work, "rev-parse", "HEAD"),
      }),
      [".github/workflows/deploy.yml"],
    );

    git(work, "checkout", "-q", "-b", "outside-task", startingCommit);
    await writeFile(join(work, "outside.txt"), "change\n");
    git(work, "add", "-f", "outside.txt");
    git(work, "commit", "-q", "-m", "change other file");
    await mkdir(join(work, "nested", ".github", "workflows"), {
      recursive: true,
    });
    await writeFile(
      join(work, "nested", ".github", "workflows", "ci.yml"),
      "other\n",
    );
    git(work, "add", "-f", "nested/.github/workflows/ci.yml");
    git(work, "commit", "-q", "-m", "change nested path");
    const outside = git(work, "rev-parse", "HEAD");
    assert.deepEqual(
      await workflowFiles(publisher, { startingCommit, commit: outside }),
      [],
    );
  }));

test("a workflow-file change ends failed before remote reads, pushes or PR creation", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const startingCommit = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "task");
    await mkdir(join(work, ".github", "workflows"), { recursive: true });
    await writeFile(join(work, ".github", "workflows", "ci.yml"), "name: ci\n");
    git(work, "add", "-f", ".github/workflows/ci.yml");
    git(work, "commit", "-q", "-m", "add workflow");
    const head = git(work, "rev-parse", "HEAD");
    assert.deepEqual(
      await workflowFiles(
        directPushPublisher({ secrets: () => [], repositoryPath: work }),
        { startingCommit, commit: head },
      ),
      [".github/workflows/ci.yml"],
    );
    const trackerCalls: Call[] = [];
    let remoteReads = 0;
    let pushes = 0;
    const workflowChecks: { startingCommit: string; commit: string }[] = [];
    const publisher = createGitPublisher({
      secrets: () => [],
      repositoryPath: work,
    });
    const publication = {
      git: {
        ...publisher,
        async changedFiles(args: Parameters<typeof publisher.changedFiles>[0]) {
          workflowChecks.push(args);
          return publisher.changedFiles(args);
        },
        async remoteBranchSha(
          args: Parameters<typeof publisher.remoteBranchSha>[0],
        ) {
          remoteReads += 1;
          return publisher.remoteBranchSha(args);
        },
        async publishBranch(
          args: Parameters<typeof publisher.publishBranch>[0],
        ) {
          pushes += 1;
          return publisher.publishBranch(args);
        },
      },
      tracker: fakeTracker(trackerCalls),
    };
    await assert.rejects(
      runTask(task, runner([], head), stateDirectory, {
        coordinatorIdentity,
        startFromMain: { repositoryPath: work },
        publication,
      }),
      /workflow-files-need-human/u,
    );
    const state = JSON.parse(
      await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
    ) as {
      status: string;
      failedStage: string;
      currentHead: string;
      publicationNeedsAttention?: boolean;
    };
    assert.equal(workflowChecks.length, 1);
    assert.equal(workflowChecks[0]!.startingCommit, startingCommit);
    assert.equal(workflowChecks[0]!.commit, head);
    assert.equal(remoteReads, 0);
    assert.equal(state.status, "failed");
    assert.equal(state.failedStage, "workflow-files-need-human");
    assert.equal(state.currentHead, head);
    assert.equal(state.publicationNeedsAttention, false);
    assert.equal(pushes, 0);
    assert.deepEqual(trackerCalls, []);
    assert.equal(
      git(
        remote,
        "for-each-ref",
        "--format=%(refname)",
        "refs/heads/factory/issue-8",
      ),
      "",
    );
  }));

test("a workflow-file change stops the run before any checks attempt, including one added by a correction", () =>
  environment(async ({ work, stateDirectory }) => {
    git(work, "checkout", "-q", "-b", "task");
    await mkdir(join(work, ".github", "workflows"), { recursive: true });
    await writeFile(join(work, ".github", "workflows", "ci.yml"), "name: ci\n");
    git(work, "add", "-f", ".github/workflows/ci.yml");
    git(work, "commit", "-q", "-m", "add workflow");
    const head = git(work, "rev-parse", "HEAD");
    const order: string[] = [];
    const publisher = createGitPublisher({
      secrets: () => [],
      repositoryPath: work,
    });
    await assert.rejects(
      runTask(task, runner(order, head), stateDirectory, {
        coordinatorIdentity,
        startFromMain: { repositoryPath: work },
        publication: { git: publisher, tracker: fakeTracker([]) },
      }),
      /workflow-files-need-human/u,
    );
    assert.equal(order.includes("checks"), false);
    const state = JSON.parse(
      await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
    ) as { status: string; failedStage: string; events: { type: string }[] };
    assert.equal(state.status, "failed");
    assert.equal(state.failedStage, "workflow-files-need-human");
    assert.equal(
      state.events.some((event) => event.type === "publication-started"),
      false,
    );
  }));
