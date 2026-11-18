import { test } from "node:test";
import assert from "node:assert/strict";
import { selectSmoke } from "./automatic-smoke.mjs";

const sha = "a".repeat(40);
const repo = "owner/repo";
function fixture() {
  const pr = {
    number: 42,
    state: "open",
    head: { sha, repo: { full_name: repo } },
    base: { repo: { full_name: repo } },
  };
  const run = {
    workflow_id: 7,
    event: "pull_request",
    head_sha: sha,
    head_repository: { full_name: repo },
    pull_requests: [{ number: 42, head: { sha } }],
  };
  return { pr, run };
}
function apiFor({ pr, run }) {
  return {
    actions: {
      getWorkflow: async () => ({ data: { id: 7 } }),
      getWorkflowRun: async () => ({ data: run }),
    },
    pulls: { get: async () => ({ data: pr }) },
    repos: {
      listPullRequestsAssociatedWithCommit: async () => ({
        data: [{ number: 42, head: { sha } }],
      }),
    },
  };
}
test("only the enabled exact current same-repository PR is selected", async () => {
  const config = { enabled: true, pr: 42, sha };
  const request = { owner: "owner", repo: "repo", run: 1 };
  assert.equal(await selectSmoke(apiFor(fixture()), request, config), sha);
  const unassociated = fixture();
  unassociated.run.pull_requests = [];
  assert.equal(await selectSmoke(apiFor(unassociated), request, config), sha);
  for (const mutate of [
    (f) => {
      f.run.workflow_id = 8;
    },
    (f) => {
      f.run.event = "push";
    },
    (f) => {
      f.run.head_sha = "b".repeat(40);
    },
    (f) => {
      f.run.head_repository.full_name = "fork/repo";
    },
    (f) => {
      f.run.pull_requests.push(f.run.pull_requests[0]);
    },
    (f) => {
      f.pr.state = "closed";
    },
    (f) => {
      f.pr.head.sha = "b".repeat(40);
    },
    (f) => {
      f.pr.head.repo.full_name = "fork/repo";
    },
  ]) {
    const f = fixture();
    mutate(f);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await assert.rejects(selectSmoke(apiFor(f), request, config));
  }
  assert.equal(await selectSmoke({}, request, { enabled: false }), null);
});
