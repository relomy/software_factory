import assert from "node:assert/strict";
import test from "node:test";
import { routeImplementRequest } from "./implement-routing.ts";
import { issueTaskId } from "./issue-task.ts";
import { retryProblem } from "./retry.ts";
import type { RetryCandidate } from "./retry.ts";
import { record } from "./retry-fixture.ts";

const head = "a".repeat(40);
const taskId = issueTaskId("owner-repo", 1);
const trusted = { repo: "owner/repo", issue: 1 };

// A setup failure saved before the association was persisted: the record names the task and its branch only.
function legacy(extra: Record<string, unknown> = {}): RetryCandidate {
  return record("checks-failed", {
    taskId,
    sourceAssociation: undefined,
    runRepository: {
      status: "initialized",
      taskRef: `refs/heads/factory/${taskId}`,
    },
    failedStage: "setup",
    setupFailure: {
      command: "uv sync",
      exitCode: 1,
      timedOut: false,
      output: "",
      commit: head,
    },
    ...extra,
  }) as RetryCandidate;
}
const options = { trusted, task: { input: { head, comments: [] } } };

test("an explicit retry recovers the association a setup failure never saved", () => {
  assert.deepEqual(retryProblem(legacy(), options), {
    basis: "setup",
    recoveredAssociation: trusted,
  });
  assert.deepEqual(routeImplementRequest(legacy(), options), {
    route: "retry",
    basis: "setup",
    recoveredAssociation: trusted,
  });
});

test("without a trusted request the missing association stays unavailable", () => {
  assert.equal(
    retryProblem(legacy(), { task: options.task }).refusal,
    "unavailable-record",
  );
});

test("conflicting or ambiguous identity is refused with a next step", () => {
  const cases: Array<[string, RetryCandidate]> = [
    ["another task id", legacy({ taskId: issueTaskId("owner-repo", 2) })],
    [
      "another saved target",
      legacy({
        activityTarget: { repo: "owner/other", number: 1, kind: "issue" },
      }),
    ],
    [
      "no branch evidence",
      legacy({ runRepository: { status: "initialized" } }),
    ],
    [
      "another branch",
      legacy({
        runRepository: {
          status: "initialized",
          taskRef: "refs/heads/factory/other",
        },
      }),
    ],
  ];
  for (const [name, saved] of cases) {
    const decision = retryProblem(saved, options);
    assert.equal(decision.refusal, "unavailable-record", name);
    assert.match(decision.message!, /identity/u, name);
    const routed = routeImplementRequest(saved, options);
    assert.equal(routed.route, "refuse", name);
    assert.match(
      routed.code === "unavailable-record" ? routed.message : "",
      /inspect/iu,
      name,
    );
  }
});

test("recovery applies only to a setup failure on the starting commit", () => {
  for (const saved of [
    legacy({ failedStage: undefined, setupFailure: undefined }),
    legacy({ currentHead: "b".repeat(40) }),
    record("needs-human", {
      taskId,
      sourceAssociation: undefined,
      reasonKind: "question",
    }),
  ])
    assert.equal(retryProblem(saved, options).refusal, "unavailable-record");
});

test("recovery keeps the cleanup, publication and retry cap guards", () => {
  assert.equal(
    retryProblem(legacy({ cleanupError: "x" }), options).refusal,
    "cleanup-unconfirmed",
  );
  assert.equal(
    retryProblem(legacy({ publication: {} }), options).refusal,
    "not-retryable",
  );
  assert.equal(
    retryProblem(legacy({ runNumber: 3 }), options).refusal,
    "cap-reached",
  );
});
