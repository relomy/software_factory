// What publication validation's setup re-run and the pre-push hook see as FACTORY_DIFF_BASE when a run publishes its
// draft pull request from its saved state: the run's diff base, or nothing when it cannot be determined.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import { publishDraftPullRequest } from "./publication.ts";
import { fixture, ref } from "./publication-independent-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;
interface Scenario {
  // What setup must see: a commit, or "unset" for no variable.
  expected: string;
  run: {
    startingCommit: string;
    currentHead: string;
    pullRequestReview?: { mergeBase: string };
  };
}

// Publishes the run's head through the draft pull request path. Setup fails publication unless it sees the expected
// value, and records what it saw; the pre-push hook, run in the same environment, fails it unless it sees the same.
async function publishSeeing(
  t: TestContext,
  scenario: (f: Fixture) => Promise<Scenario>,
) {
  const f = await fixture(t, {
    ignore: "seen-diff-base",
    hook: '#!/bin/sh\ntest "$(cat seen-diff-base)" = "${FACTORY_DIFF_BASE-unset}"\n',
  });
  const { expected, run } = await scenario(f);
  await publishDraftPullRequest({
    publication: {
      git: f.publisher,
      tracker: {
        findPullRequest: async () => null,
        createDraftPullRequest: async () => ({ number: 1, draft: true }),
      },
    },
    task: { id: "issue-8" },
    state: {
      ...run,
      runRepository: f.runRepository,
      prTitle: "title",
      prBody: "body",
      executionConfig: {
        setupCommands: [
          `test "\${FACTORY_DIFF_BASE-unset}" = '${expected}'`,
          'printf %s "${FACTORY_DIFF_BASE-unset}" > seen-diff-base',
        ],
      },
    },
  });
  assert.equal(git(f.remote, "rev-parse", ref), run.currentHead);
}

test("an implement run's publication validation setup and pre-push hook see its starting commit as FACTORY_DIFF_BASE", (t) =>
  publishSeeing(t, async (f) => ({
    expected: f.startingCommit,
    run: {
      startingCommit: f.startingCommit,
      currentHead: await f.commitInRun("two\n"),
    },
  })));

test("a review run's publication validation setup sees the review's merge-base as FACTORY_DIFF_BASE, not the pull request head it started from", (t) =>
  publishSeeing(t, async (f) => {
    const prHead = await f.commitInRun("two\n");
    return {
      expected: f.startingCommit,
      run: {
        startingCommit: prHead,
        currentHead: await f.commitInRun("three\n"),
        pullRequestReview: { mergeBase: f.startingCommit },
      },
    };
  }));

// Publication requires a starting commit, so the value is undeterminable only when the saved one is not a full hash.
test("a run whose diff base cannot be determined publishes without FACTORY_DIFF_BASE", (t) =>
  publishSeeing(t, async (f) => ({
    expected: "unset",
    run: {
      startingCommit: f.startingCommit.slice(0, 12),
      currentHead: await f.commitInRun("two\n"),
    },
  })));
