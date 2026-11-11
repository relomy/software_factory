import assert from "node:assert/strict";
import { test } from "node:test";
import {
  prepareForkValidation,
  finishForkValidation,
  prepareRoutineValidation,
  finishRoutineValidation,
} from "./fork-validation.mjs";

const sha = "a".repeat(40);
function routine(head = sha, changes = {}) {
  const f = fixture(head);
  f.api.actions = {
    getWorkflow: async () => ({ data: { id: 10 } }),
    getWorkflowRun: async () => ({
      data: {
        workflow_id: 10,
        event: "pull_request",
        head_sha: sha,
        head_repository: { full_name: "contributor/fork" },
        pull_requests: [{ number: 123, head: { sha } }],
        conclusion: "success",
        ...changes,
      },
    }),
  };
  return f;
}
const request = {
  owner: "relomy",
  repo: "software_factory",
  run: 1,
  url: "https://github.com/run/2",
};

test("a forged successful PR job only requests fresh validation, never publishes success", async () => {
  const { api, statuses } = routine();
  const result = await prepareRoutineValidation(api, request);
  assert.deepEqual(result, { sha, pr: 123 });
  assert.deepEqual(
    statuses.map((s) => s.state),
    ["pending"]
  );
  await finishRoutineValidation(api, { ...request, sha, result: "failure" });
  assert.deepEqual(
    statuses.map((s) => s.state),
    ["pending", "failure"]
  );
});

test("trusted completion rejects changed heads and unrelated source runs", async () => {
  for (const [head, changes] of [
    ["b".repeat(40), {}],
    [sha, { workflow_id: 99 }],
    [sha, { event: "workflow_dispatch" }],
    [sha, { head_repository: { full_name: "foreign/repo" } }],
    [sha, { pull_requests: [] }],
  ]) {
    const { api, statuses } = routine(head, changes);
    await assert.rejects(
      finishRoutineValidation(api, { ...request, sha, result: "success" })
    );
    assert.deepEqual(statuses, []);
  }
});

test("only successful trusted execution validates the exact requested revision", async () => {
  for (const result of ["success", "failure", "cancelled", "skipped", ""]) {
    const { api, statuses } = routine();
    await prepareRoutineValidation(api, request);
    await finishRoutineValidation(api, { ...request, sha, result });
    assert.equal(
      statuses.at(-1).state,
      result === "success" ? "success" : "failure"
    );
    assert.equal(statuses.at(-1).sha, sha);
  }
  const { api, statuses } = routine();
  await assert.rejects(
    finishRoutineValidation(api, {
      ...request,
      sha: "b".repeat(40),
      result: "success",
    })
  );
  assert.deepEqual(statuses, []);
});
test("a superseded validation of the same SHA cannot overwrite the newer result", async () => {
  const { api, statuses } = routine();
  await prepareRoutineValidation(api, request);
  const newer = { ...request, url: "https://github.com/run/3" };
  await prepareRoutineValidation(api, newer);
  await finishRoutineValidation(api, { ...newer, sha, result: "failure" });
  await assert.rejects(
    finishRoutineValidation(api, { ...request, sha, result: "success" })
  );
  assert.equal(statuses.at(-1).state, "failure");
});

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
      listCommitStatusesForRef: async () => ({ data: [...statuses].reverse() }),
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
    await prepareForkValidation(api, {
      owner: "relomy",
      repo: "software_factory",
      pr: "123",
      sha,
    });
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
