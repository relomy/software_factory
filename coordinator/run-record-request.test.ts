// The crash fallback's record of a run that ended before the engine saved one: its repository, target and task come
// from the request the CLI parsed, and stay null only where the request does not say.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { requestFactsOf } from "./cli-request-facts.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import { fallbackRunRecord } from "./run-record.ts";

// The fixture's checkout has the origin `https://github.com/owner/project.git`.
const checkout = async (t: Parameters<typeof exploreFixture>[0]) =>
  (await exploreFixture(t)).args[2]!;

test("an implementation request names its repository, issue and task", async (t) => {
  const repo = await checkout(t);
  const request = requestFactsOf(["run", "--issue", "9", "--repo", repo]);
  assert.deepEqual(request, {
    operation: "implement",
    repository: "owner/project",
    number: 9,
    taskId: "github-owner-project-issue-9",
  });
  const record = fallbackRunRecord(request, 1);
  assert.deepEqual(record.target, { repository: "owner/project", number: 9 });
  assert.equal(record.taskId, "github-owner-project-issue-9");
  assert.equal(
    requestFactsOf(["run", "--issue", "9", "--repo", repo, "--no-writers"])
      .taskId,
    "github-owner-project-issue-9-dry",
  );
});

test("a review request names its repository and pull request, and an Explore request its issue", async (t) => {
  const repo = await checkout(t);
  assert.deepEqual(requestFactsOf(["review", "--pr", "77", "--repo", repo]), {
    operation: "review",
    repository: "owner/project",
    number: 77,
    taskId: null,
  });
  assert.deepEqual(
    requestFactsOf(["explore", "--repo", repo, "--issue", "9"]),
    {
      operation: "explore",
      repository: "owner/project",
      number: 9,
      taskId: null,
    },
  );
});

test("an update-branch request names its repository and pull request", async (t) => {
  const repo = await checkout(t);
  assert.deepEqual(
    requestFactsOf(["update-branch", "--pr", "77", "--repo", repo]),
    {
      operation: "update-branch",
      repository: "owner/project",
      number: 77,
      taskId: null,
    },
  );
});

test("what the request does not say stays null", async (t) => {
  const repo = await checkout(t);
  assert.deepEqual(requestFactsOf(["run", "--task", "task.json"]), {
    operation: "implement",
    repository: null,
    number: null,
    taskId: null,
  });
  assert.equal(requestFactsOf(["status"]).operation, null);
  assert.equal(requestFactsOf(["run", "--issue", "0"]).number, null);
  assert.equal(requestFactsOf(["review", "--pr", "x"]).number, null);
  // A request that is not valid names only the operation.
  assert.deepEqual(requestFactsOf(["explore", "--bogus", "1"]), {
    operation: "explore",
    repository: null,
    number: null,
    taskId: null,
  });
  // A checkout whose origin cannot be read leaves the repository unknown but keeps the issue.
  const unreadable = requestFactsOf(["run", "--issue", "9", "--repo", "/nope"]);
  assert.equal(unreadable.repository, null);
  assert.equal(unreadable.number, 9);
  assert.equal(
    requestFactsOf(["run", "--issue", "9", "--repo", repo]).repository,
    "owner/project",
  );
});

test("a writer flag without a value does not swallow the option that follows it", async (t) => {
  const repo = await checkout(t);
  assert.deepEqual(
    requestFactsOf([
      "review",
      "--writer-app-key-file",
      "--pr",
      "77",
      "--repo",
      repo,
    ]),
    {
      operation: "review",
      repository: "owner/project",
      number: 77,
      taskId: null,
    },
  );
});
