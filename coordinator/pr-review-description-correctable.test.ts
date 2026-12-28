// A pull request review may correct the description only when the pull request's text is still the factory's own, as
// the hash in its footer says (ADR 0019): the engine tells the review phase which it is.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { directPushPublisher } from "./direct-push-fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { selectedTask } from "./model-selection-fixtures.ts";
import { withTextHash } from "./publication.ts";
import {
  coordinatorIdentity,
  environment,
  fakeTracker,
  pullRequest,
  task,
} from "./pr-review-fixture.ts";

async function descriptionCorrectableFor(edit: (body: string) => string) {
  let seen: unknown;
  await environment(async ({ work, prHead, comparisonFor, stateDirectory }) => {
    const opened = pullRequest(prHead, comparisonFor());
    const runner = {
      async run(phase: string, given: { descriptionCorrectable?: boolean }) {
        if (phase === "checks") return { result: "passed" };
        seen = given.descriptionCorrectable;
        return {
          result: "reviewed",
          prReview: true,
          reviewedHead: prHead,
          head: prHead,
          findings: [],
        };
      },
    };
    await selectedTask("claude", task, runner, stateDirectory, {
      coordinatorIdentity,
      reviewPullRequest: {
        ...opened,
        body: edit(withTextHash(opened.body)),
      },
      publication: {
        git: directPushPublisher({ secrets: () => [], repositoryPath: work }),
        tracker: fakeTracker([]),
      },
    });
  });
  return seen;
}

test("the review phase may correct the description of a pull request whose text still has the hash the factory wrote", async () => {
  assert.equal(await descriptionCorrectableFor((body) => body), true);
});

test("the review phase may not correct a description that was changed, or a footer with no hash", async () => {
  assert.equal(
    await descriptionCorrectableFor((body) =>
      body.replace("Original", "Edited"),
    ),
    false,
  );
  assert.equal(
    await descriptionCorrectableFor((body) =>
      body.replace(/<!-- software-factory-text:[^\n]*\n/u, ""),
    ),
    false,
  );
});
