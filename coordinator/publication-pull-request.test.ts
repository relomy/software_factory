// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  closingReference,
  createGitPublisher,
  createProductionPublication,
  publishDraftPullRequest,
} from "./publication.ts";
import {
  commitChange,
  coordinatorIdentity,
  environment,
  fakeTracker,
  prBody,
  reviewable,
  runner,
  task,
} from "./publication-fixtures.ts";
import type { Call, RunView, TrackerRequest } from "./publication-fixtures.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

type CreateRequest = { base: string; body: string };
type ProductionArgs = Parameters<typeof createProductionPublication>[0];

test("passing checks publish the branch from main and open one draft PR before review", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const main = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "impl");
    const head = await commitChange(work, "two\n");
    const order: string[] = [];
    const trackerCalls: Call[] = [];
    const publication = {
      git: createGitPublisher({ secrets: () => [], repositoryPath: work }),
      tracker: fakeTracker(trackerCalls),
    };
    const wrapped = runner(order, head);
    const original = publication.tracker.createDraftPullRequest;
    publication.tracker.createDraftPullRequest = async (
      args: TrackerRequest
    ) => {
      order.push("create-pr");
      return original(args);
    };

    const state: RunView = await runTask(task, wrapped, stateDirectory, {
      coordinatorIdentity,
      startFromMain: { repositoryPath: work },
      publication,
    });

    assert.deepEqual(order, [
      "implementation",
      "checks",
      "create-pr",
      "review",
    ]);
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/issue-8"), head);
    assert.equal(state.startingCommit, main);
    assert.equal(state.publication!.branch, "factory/issue-8");
    assert.equal(state.publication!.commit, head);
    assert.equal(state.publication!.pullRequest!.number, 7);
    const create = trackerCalls.find(
      ([kind]) => kind === "create"
    )![1] as CreateRequest;
    assert.equal(create.base, "main");
    assert.ok(create.body.startsWith(prBody));
    assert.match(
      create.body,
      /<!-- software-factory-run:issue-8 -->\n(?:Closes #8\n)?Starting commit: [a-f0-9]{40}\nHead: [a-f0-9]{40}\n$/u
    );
    assert.doesNotMatch(create.body, /Draft pull request for run/u);
    assert.match(create.body, /<!-- software-factory-run:issue-8 -->/);
    assert.equal(
      // prettier-ignore
      (await JSON.parse(
          await readFile(join(stateDirectory, "issue-8.json"), "utf8")
        ) as { publication: { commit: string } })
        .publication.commit,
      head
    );
  }));

test("invalid implementation PR text blocks before creating a draft", () =>
  environment(async ({ work, stateDirectory }) => {
    const head = await commitChange(work, "two\n");
    for (const [invalidIndex, invalid] of [
      { prTitle: "", prBody },
      { prTitle: "feat: title", prBody: "## Summary\nmissing sections" },
      { prTitle: "feat: title", prBody: undefined },
      { prTitle: undefined, prBody },
      { prTitle: 7, prBody },
      { prTitle: "feat: title", prBody: 7 },
      { prTitle: "feat: title\nCloses #123", prBody },
      { prTitle: "feat: title", prBody: `${prBody}\nCloses #123` },
      {
        prTitle: "feat: title",
        prBody: `${prBody}\n<!-- software-factory-run:spoof -->`,
      },
    ].entries()) {
      const calls: Call[] = [];
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const state: RunView = await runTask(
        { ...task, id: `${task.id}-${invalidIndex}` },
        {
          async run(phase: string) {
            if (phase === "implementation")
              return { result: "implemented", head, ...invalid };
            if (phase === "checks") return { result: "passed" };
            return { result: "reviewed", head };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          startFromMain: { repositoryPath: work },
          publication: {
            git: createGitPublisher({
              secrets: () => [],
              repositoryPath: work,
            }),
            tracker: fakeTracker(calls),
          },
        }
      );
      assert.equal(state.status, "needs-human");
      assert.equal(state.reasonKind, "invalid-pr-text");
      assert.match(state.reason ?? "", /prTitle|prBody/u);
      assert.equal(state.questions, undefined);
      assert.equal(
        calls.some(([kind]) => kind === "create"),
        false
      );
    }
  }));

test("no-writers implementation does not require PR text", () =>
  environment(async ({ work, stateDirectory }) => {
    git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "impl");
    const head = await commitChange(work, "two\n");
    const state: RunView = await runTask(
      task,
      {
        async run(phase: string, context: { currentHead: string }) {
          if (phase === "implementation")
            return { result: "implemented", head };
          if (phase === "checks") return { result: "passed" };
          return { result: "reviewed", reviewedHead: context.currentHead };
        },
      },
      stateDirectory,
      { coordinatorIdentity, startFromMain: { repositoryPath: work } }
    );
    assert.equal(state.status, "human-review");
    assert.equal(state.currentHead, head);
    assert.equal(state.prTitle, undefined);
  }));

test("the created draft PR body closes the source issue when the publication names one", () =>
  environment(async ({ work }) => {
    const main = git(work, "rev-parse", "main");
    const head = await commitChange(work, "two\n");
    const calls: Call[] = [];
    const publication = {
      git: createGitPublisher({ secrets: () => [], repositoryPath: work }),
      tracker: fakeTracker(calls),
      closes: "#8",
    };
    await publishDraftPullRequest({
      publication,
      ...reviewable(head, { startingCommit: main }),
    });
    const create = calls.find(
      ([kind]) => kind === "create"
    )![1] as CreateRequest;
    assert.match(create.body, /^## Summary/mu);
    assert.match(create.body, /\nCloses #8\n/mu);
    assert.match(create.body, /<!-- software-factory-run:issue-8 -->/);
  }));

test("failed checks publish nothing", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const head = await commitChange(work, "two\n");
    const trackerCalls: Call[] = [];
    let fixes = 0;
    const failing = {
      async run(
        phase: string,
        context: { baseline?: boolean; currentHead: string }
      ) {
        if (context.baseline) return { result: "passed" };
        if (phase === "implementation")
          return {
            result: "implemented",
            head,
            prTitle: "feat: do it",
            prBody,
          };
        if (phase === "correction")
          return {
            result: "implemented",
            head: await commitChange(work, `fix${++fixes}\n`),
          };
        return { result: "failed", findings: ["bad"] };
      },
    };
    const state: RunView = await runTask(task, failing, stateDirectory, {
      coordinatorIdentity,
      startFromMain: { repositoryPath: work },
      publication: {
        git: createGitPublisher({ secrets: () => [], repositoryPath: work }),
        tracker: fakeTracker(trackerCalls),
      },
    });
    assert.equal(state.status, "checks-failed");
    assert.deepEqual(trackerCalls, []);
    assert.equal(git(remote, "branch", "--list", "factory/*"), "");
  }));

test("an existing PR for the run is reused, not duplicated", () =>
  environment(async ({ work, stateDirectory }) => {
    const head = await commitChange(work, "two\n");
    const trackerCalls: Call[] = [];
    const existing = {
      number: 3,
      url: "https://example.invalid/pull/3",
      draft: true,
    };
    const state: RunView = await runTask(
      task,
      runner([], head),
      stateDirectory,
      {
        coordinatorIdentity,
        startFromMain: { repositoryPath: work },
        publication: {
          git: createGitPublisher({ secrets: () => [], repositoryPath: work }),
          tracker: fakeTracker(trackerCalls, existing),
        },
      }
    );
    assert.equal(state.publication!.pullRequest!.number, 3);
    assert.equal(
      trackerCalls.some(([kind]) => kind === "create"),
      false
    );
  }));

test("production publication fails closed on a session that cannot write", () => {
  const tracker = fakeTracker([]);
  assert.throws(
    () =>
      createProductionPublication({
        // @ts-expect-error TS2322: a `none` session, on purpose
        session: fakeWriterSession({ mode: "none" }),
        repositoryPath: ".",
        tracker,
      }),
    /writer session that can write/
  );
  assert.ok(
    createProductionPublication({
      session: fakeWriterSession({ mode: "explicit-credential" }),
      repositoryPath: ".",
      tracker,
    } as ProductionArgs).git
  );
});

test("a source issue in another repository is referenced as owner/repo#N", () => {
  assert.equal(closingReference({ issue: 8, repo: "acme/tool" }), "#8");
  assert.equal(
    closingReference({ issue: 8, issueRepo: "acme/tool", repo: "acme/tool" }),
    "#8"
  );
  assert.equal(
    closingReference({ issue: 8, issueRepo: "acme/other", repo: "acme/tool" }),
    "acme/other#8"
  );
});
