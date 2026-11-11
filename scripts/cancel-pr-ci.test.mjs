import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Execute the deployed github-script handler against the GitHub API boundary.
async function cancel(action, runs, options = {}) {
  const source = readFileSync(".github/workflows/cancel-pr-ci.yml", "utf8")
    .split("script: |\n")[1]
    .split("\n")
    .map((line) => line.slice(12))
    .join("\n");
  const cancelled = [];
  const github = {
    rest: {
      pulls: {
        get: async () => ({
          data: { state: "open", head: { sha: "current" }, ...options.pr },
        }),
      },
      actions: {
        listWorkflowRuns: "list",
        getWorkflowRun: async ({ run_id }) => ({
          data: options.sources?.[run_id] ?? {
            status: options.racedStatus ?? "completed",
          },
        }),
        cancelWorkflowRun: async ({ run_id }) => {
          cancelled.push(run_id);
          if (options.error) throw options.error;
        },
      },
    },
    paginate: async (method, params) => {
      assert.equal(method, "list");
      assert.ok(["ci.yml", "ci-status.yml"].includes(params.workflow_id));
      return params.workflow_id === "ci.yml"
        ? runs
        : (options.trustedRuns ?? []);
    },
  };
  const context = {
    repo: { owner: "example", repo: "repo" },
    payload: options.workflowRun
      ? { workflow_run: { pull_requests: [{ number: 96 }] } }
      : { action, pull_request: { number: 96 } },
  };
  await new (Object.getPrototypeOf(async function () {}).constructor)(
    "github",
    "context",
    source
  )(github, context);
  return cancelled;
}

const run = (id, overrides = {}) => ({
  id,
  event: "pull_request",
  status: "queued",
  head_sha: "old",
  pull_requests: [{ number: 96 }],
  ...overrides,
});

test("closure cancels trusted validation using its source request association", async () => {
  assert.deepEqual(
    await cancel("closed", [], {
      pr: { state: "closed" },
      trustedRuns: [
        {
          id: 20,
          event: "workflow_run",
          status: "queued",
          display_title: "CI request 10",
        },
      ],
      sources: { 10: run(10) },
    }),
    [20]
  );
});

test("supersession cancels only obsolete PR work, preserving current revision and main", async () => {
  assert.deepEqual(
    await cancel("synchronize", [
      run(1),
      run(2, { status: "in_progress" }),
      run(3, { head_sha: "current" }),
      run(4, { event: "push" }),
      run(5, { pull_requests: [{ number: 97 }] }),
      run(6, { status: "completed" }),
    ]),
    [1, 2]
  );
});

test("both merged and unmerged closure cancel queued and running work", async () => {
  for (const merged of [true, false]) {
    assert.deepEqual(
      await cancel(
        "closed",
        [run(1), run(2, { status: "in_progress", head_sha: "current" })],
        { pr: { state: "closed", merged } }
      ),
      [1, 2]
    );
  }
});

test("a run completing during cancellation does not prevent remaining cancellations", async () => {
  assert.deepEqual(
    await cancel("closed", [run(1), run(2)], {
      pr: { state: "closed" },
      error: { status: 409 },
    }),
    [1, 2]
  );
});

test("a rejected cancellation of an active run remains a visible failure", async () => {
  await assert.rejects(
    cancel("closed", [run(1)], {
      pr: { state: "closed" },
      error: { status: 409 },
      racedStatus: "queued",
    }),
    (error) => error.status === 409
  );
});

test("permission failures remain visible", async () => {
  await assert.rejects(
    cancel("closed", [run(1)], {
      pr: { state: "closed" },
      error: new Error("forbidden"),
    }),
    /forbidden/
  );
});

test("late-created runs are cancelled after closure without a new Mac job", async () => {
  assert.deepEqual(
    await cancel(undefined, [run(1)], {
      workflowRun: true,
      pr: { state: "closed" },
    }),
    [1]
  );
});

test("delayed closure events preserve a reopened PR's current revision", async () => {
  assert.deepEqual(
    await cancel("closed", [run(1, { head_sha: "current" }), run(2)]),
    [2]
  );
});
