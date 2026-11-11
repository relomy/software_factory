import assert from "node:assert/strict";
import { test } from "node:test";
import {
  prepareForkValidation,
  finishForkValidation,
  reportRoutineValidation,
} from "./fork-validation.mjs";

const sha = "a".repeat(40);
function fixture(head = sha, changes = {}) {
  const statuses = [];
  const api = {
    pulls: {
      get: async () => ({
        data: {
          state: "open",
          head: { sha: head, repo: { full_name: "contributor/fork" } },
          base: { repo: { full_name: "relomy/software_factory" } },
          ...changes,
        },
      }),
    },
    repos: {
      createCommitStatus: async (status) => statuses.push(status),
      listPullRequestsAssociatedWithCommit: async () => ({ data: [] }),
    },
  };
  return { api, statuses };
}

test("explicit fork request binds pending validation and checkout to the current head", async () => {
  const { api, statuses } = fixture();
  const result = await prepareForkValidation(api, {
    owner: "relomy",
    repo: "software_factory",
    pr: "123",
    sha,
    url: "https://github.com/relomy/software_factory/actions/runs/1",
  });
  assert.deepEqual(result, { pr: 123, sha });
  assert.equal(statuses[0].sha, sha);
  assert.equal(statuses[0].state, "pending");
  assert.equal(statuses[0].context, "CI validation");
});

test("closed, deleted, same-repository and foreign-base PRs are rejected", async () => {
  for (const changes of [
    { state: "closed" },
    { head: { sha, repo: null } },
    { head: { sha, repo: { full_name: "relomy/software_factory" } } },
    { base: { repo: { full_name: "other/repo" } } },
  ]) {
    const { api, statuses } = fixture(sha, changes);
    await assert.rejects(
      prepareForkValidation(api, {
        owner: "relomy",
        repo: "software_factory",
        pr: "123",
        sha,
      })
    );
    assert.deepEqual(statuses, []);
  }
});

test("completion reports actual test result only on the requested revision", async () => {
  for (const [result, expected] of [
    ["success", "success"],
    ["failure", "failure"],
    ["cancelled", "failure"],
    ["skipped", "failure"],
  ]) {
    const { api, statuses } = fixture();
    await finishForkValidation(api, {
      owner: "relomy",
      repo: "software_factory",
      pr: "123",
      sha,
      result,
    });
    assert.equal(statuses.at(-1).sha, sha);
    assert.equal(statuses.at(-1).state, expected);
  }
  const { api, statuses } = fixture("b".repeat(40));
  await assert.rejects(
    finishForkValidation(api, {
      owner: "relomy",
      repo: "software_factory",
      pr: "123",
      sha,
      result: "success",
    })
  );
  assert.deepEqual(statuses, []);
});

test("stale or malformed requests cannot queue tests or write statuses", async () => {
  for (const request of [
    { pr: "123", sha: "b".repeat(40) },
    { pr: "123;echo bad", sha },
    { pr: "123", sha: "main" },
  ]) {
    const { api, statuses } = fixture();
    await assert.rejects(
      prepareForkValidation(api, {
        owner: "relomy",
        repo: "software_factory",
        ...request,
      })
    );
    assert.deepEqual(statuses, []);
  }
});

test("routine results require the real CI workflow and executed formatting/tests, never a dispatch", async () => {
  for (const [event, conclusion, expected] of [
    ["pull_request", "success", "success"],
    ["pull_request", "failure", "failure"],
    ["workflow_dispatch", "success", null],
    ["pull_request", "skipped", null],
  ]) {
    const { api, statuses } = fixture();
    api.actions = {
      getWorkflow: async () => ({ data: { id: 10 } }),
      getWorkflowRun: async () => ({
        data: {
          workflow_id: 10,
          event,
          head_sha: sha,
          html_url: "https://github.com/run",
          conclusion,
          pull_requests: [{ number: 123, head: { sha } }],
        },
      }),
      listJobsForWorkflowRun: async () => ({
        data: { jobs: [{ name: "Formatting and tests", conclusion }] },
      }),
    };
    await reportRoutineValidation(api, {
      owner: "relomy",
      repo: "software_factory",
      run: 1,
    });
    assert.equal(statuses[0]?.state ?? null, expected);
    if (expected) assert.equal(statuses[0].sha, sha);
  }
});

test("unrelated, stale and unassociated routine runs cannot satisfy a PR", async () => {
  for (const change of [
    { workflow_id: 99 },
    { head_sha: "b".repeat(40) },
    { pull_requests: [] },
    { pull_requests: [{ number: 123, head: { sha: "b".repeat(40) } }] },
  ]) {
    const { api, statuses } = fixture();
    api.actions = {
      getWorkflow: async () => ({ data: { id: 10 } }),
      getWorkflowRun: async () => ({
        data: {
          workflow_id: 10,
          event: "pull_request",
          head_sha: sha,
          conclusion: "success",
          pull_requests: [{ number: 123, head: { sha } }],
          ...change,
        },
      }),
      listJobsForWorkflowRun: async () => ({
        data: {
          jobs: [{ name: "Formatting and tests", conclusion: "success" }],
        },
      }),
    };
    await reportRoutineValidation(api, {
      owner: "relomy",
      repo: "software_factory",
      run: 1,
    });
    assert.deepEqual(statuses, []);
  }
});

test("hosted fork results resolve API commit associations when run PR metadata is empty", async () => {
  const { api, statuses } = fixture();
  api.actions = {
    getWorkflow: async () => ({ data: { id: 10 } }),
    getWorkflowRun: async () => ({
      data: {
        workflow_id: 10,
        event: "pull_request",
        head_sha: sha,
        conclusion: "success",
        pull_requests: [],
      },
    }),
    listJobsForWorkflowRun: async () => ({
      data: { jobs: [{ name: "Formatting and tests", conclusion: "success" }] },
    }),
  };
  api.repos.listPullRequestsAssociatedWithCommit = async ({ commit_sha }) => {
    assert.equal(commit_sha, sha);
    return { data: [{ number: 123, head: { sha } }] };
  };
  await reportRoutineValidation(api, {
    owner: "relomy",
    repo: "software_factory",
    run: 1,
  });
  assert.equal(statuses[0]?.state, "success");
  assert.equal(statuses[0]?.sha, sha);
});
