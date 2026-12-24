// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { directPushPublisher } from "./direct-push-fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { parseIssueReferences } from "./issue-references.ts";
import { publishDraftPullRequest } from "./publication.ts";
import {
  commitChange,
  environment,
  fakeTracker,
  reviewable,
} from "./publication-fixtures.ts";
import type { Call } from "./publication-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("publication without a recorded starting commit is refused", () =>
  environment(async ({ remote, work }) => {
    const head = await commitChange(work, "two\n");
    await assert.rejects(
      publishDraftPullRequest({
        publication: {
          git: directPushPublisher({ secrets: () => [], repositoryPath: work }),
          tracker: fakeTracker([]),
        },
        ...reviewable(head),
      }),
      /starting commit/,
    );
    assert.equal(git(remote, "branch", "--list", "factory/*"), "");
  }));

test("a retry after a failed PR create still leaves the remote branch at the commit", () =>
  environment(async ({ remote, work }) => {
    const main = git(work, "rev-parse", "main");
    const head = await commitChange(work, "two\n");
    const publication = {
      git: directPushPublisher({ secrets: () => [], repositoryPath: work }),
      tracker: fakeTracker([]),
    };
    publication.tracker.createDraftPullRequest = async () => {
      throw new Error("gh down");
    };
    await assert.rejects(
      publishDraftPullRequest({
        publication,
        ...reviewable(head, { startingCommit: main }),
      }),
      /gh down/,
    );
    // Someone moves the remote branch before the retry.
    git(work, "checkout", "-q", "-b", "elsewhere", main);
    const stray = await commitChange(work, "stray\n");
    git(
      work,
      "push",
      "-q",
      "--force",
      "origin",
      `${stray}:refs/heads/factory/issue-8`,
    );
    git(work, "checkout", "-q", "main");
    publication.tracker = fakeTracker([]);
    await assert.rejects(
      publishDraftPullRequest({
        publication,
        recovery: true,
        ...reviewable(head, { startingCommit: main }),
      }),
      /points to a different commit/,
    );
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/issue-8"), stray);
    const published = await publishDraftPullRequest({
      publication,
      ...reviewable(head, { startingCommit: main }),
    });
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/issue-8"), head);
    assert.equal(published!.pullRequest!.number, 7);
  }));

test("a recorded publication is not trusted when the remote branch no longer holds its commit", () =>
  environment(async ({ remote, work }) => {
    const main = git(work, "rev-parse", "main");
    const head = await commitChange(work, "two\n");
    const publication = {
      git: directPushPublisher({ secrets: () => [], repositoryPath: work }),
      tracker: fakeTracker([]),
    };
    const first = await publishDraftPullRequest({
      publication,
      ...reviewable(head, { startingCommit: main }),
    });
    git(work, "checkout", "-q", "-b", "elsewhere", main);
    const moved = await commitChange(work, "someone else\n");
    git(
      work,
      "push",
      "-q",
      "--force",
      "origin",
      `${moved}:refs/heads/factory/issue-8`,
    );
    await assert.rejects(
      publishDraftPullRequest({
        publication,
        ...reviewable(head, {
          startingCommit: main,
          state: { publication: first },
        }),
      }),
      /moved/,
    );
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/issue-8"), moved);
  }));

test("a merged pull request ends in a visible failure and never gets a duplicate", () =>
  environment(async ({ remote, work }) => {
    const main = git(work, "rev-parse", "main");
    const head = await commitChange(work, "two\n");
    for (const state of ["merged"]) {
      const calls: Call[] = [];
      const tracker = fakeTracker(calls, {
        number: 3,
        url: "https://example.invalid/pull/3",
        draft: false,
        state,
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        publishDraftPullRequest({
          publication: {
            git: directPushPublisher({
              secrets: () => [],
              repositoryPath: work,
            }),
            tracker,
          },
          ...reviewable(head, { startingCommit: main }),
        }),
        new RegExp(`${state}.*#3|#3.*${state}`),
      );
      assert.equal(
        calls.some(([kind]) => kind === "create"),
        false,
      );
    }
    assert.ok(remote);
  }));

test("closed-unmerged pull requests are superseded: a new pull request links each one", () =>
  environment(async ({ remote, work }) => {
    const main = git(work, "rev-parse", "main");
    const head = await commitChange(work, "two\n");
    const calls: Call[] = [];
    const tracker = fakeTracker(calls, {
      number: 956,
      url: "https://example.invalid/pull/956",
      draft: false,
      state: "closed",
      superseded: [
        { number: 956, url: "https://example.invalid/pull/956" },
        { number: 962, url: "https://example.invalid/pull/962" },
      ],
    });
    const published = await publishDraftPullRequest({
      publication: {
        git: directPushPublisher({ secrets: () => [], repositoryPath: work }),
        tracker,
      },
      ...reviewable(head, { startingCommit: main }),
    });
    assert.equal(published?.pullRequest?.number, 7);
    const create = calls.find(([kind]) => kind === "create")![1];
    const body = String(create.body);
    assert.match(
      body,
      /Refs #956 \(superseded, closed unmerged\)\. Refs #962 \(superseded, closed unmerged\)\./u,
    );
    assert.ok(
      body.indexOf("Refs #956") < body.indexOf("software-factory-run:"),
    );
    assert.deepEqual(
      parseIssueReferences(body).map((r) => r.marked),
      [true, true],
    );
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/issue-8"), head);
  }));

// A reserved branch (`branch-reservation.ts`) is at the starting commit after a failed or interrupted first publication.
for (const [name, existing, outcome] of [
  ["no pull request", null, "opens"],
  [
    "a superseded pull request",
    {
      number: 3,
      url: "https://example.invalid/pull/3",
      draft: false,
      state: "closed",
    },
    "opens",
  ],
  [
    "an open pull request",
    {
      number: 3,
      url: "https://example.invalid/pull/3",
      draft: true,
      state: "open",
    },
    "refuses",
  ],
] as const)
  test(`recovery with the remote branch at the starting commit and ${name} ${outcome}`, () =>
    environment(async ({ remote, work }) => {
      const main = git(work, "rev-parse", "main");
      const head = await commitChange(work, "two\n");
      git(work, "push", "-q", "origin", `${main}:refs/heads/factory/issue-8`);
      const calls: Call[] = [];
      const publication = {
        git: directPushPublisher({ secrets: () => [], repositoryPath: work }),
        tracker: fakeTracker(calls, existing),
      };
      const request = {
        publication,
        recovery: true,
        ...reviewable(head, { startingCommit: main }),
      };
      if (outcome === "refuses") {
        await assert.rejects(publishDraftPullRequest(request), /pull request/u);
        assert.equal(
          git(remote, "rev-parse", "refs/heads/factory/issue-8"),
          main,
        );
        return;
      }
      await publishDraftPullRequest(request);
      assert.equal(
        git(remote, "rev-parse", "refs/heads/factory/issue-8"),
        head,
      );
      assert.ok(calls.some(([kind]) => kind === "create"));
    }));
