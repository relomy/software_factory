import assert from "node:assert/strict";
import test from "node:test";
import { routeImplementRequest } from "./implement-routing.ts";
import type { RouteDecision } from "./implement-routing.ts";
import type { RetryCandidate, RetryTask } from "./retry.ts";

type Refusal = Extract<RouteDecision, { route: "refuse" }>;
type RefusalCase = [string, RetryCandidate, string, RetryTask?];

const head = "a".repeat(40);
const runId = "123e4567-e89b-12d3-a456-426614174000";
// The saved status and reason kind each basis fixture names.
const ENDS: Record<string, Record<string, string>> = {
  question: { status: "needs-human", reasonKind: "question" },
  failed: { status: "failed" },
  "correction-budget-spent": {
    status: "checks-failed",
    reasonKind: "correction-budget-spent",
  },
  "unknown-failures": {
    status: "checks-failed",
    reasonKind: "unknown-failures",
  },
};
function record(
  basis: string,
  extra: Record<string, unknown> = {},
): RetryCandidate {
  return {
    taskId: "sample-task",
    ...(ENDS[basis] ?? { status: "checks-failed" }),
    ...(basis === "pre-existing"
      ? { checkAttempts: [{ attribution: [{ attribution: "pre-existing" }] }] }
      : {}),
    ...(basis === "setup"
      ? {
          failedStage: "setup",
          setupFailure: {
            command: "npm ci",
            output: "",
            commit: head,
            timedOut: false,
            exitCode: 1,
          },
        }
      : {}),
    sourceAssociation: { repo: "owner/repo", issue: 1 },
    runRepository: { status: "initialized" },
    startingCommit: head,
    currentHead: head,
    request: { comments: ["old"] },
    diagnosticsRunIds: [runId],
    events: [{ type: "diagnostics-linked", runId }, { type: "task-ended" }],
    history: [],
    ...extra,
  } as RetryCandidate;
}
const task = (comments = ["old", "new"], tip = head): RetryTask => ({
  input: { head: tip, comments },
});

test("routes first, publication recovery before retry rules, and every retry basis", () => {
  assert.deepEqual(routeImplementRequest(), { route: "first" });
  const publication = record("question", {
    events: [{ type: "publication-started", commit: head }],
    implementationReport: {},
    status: "failed",
    currentHead: head,
    runRepository: { status: "initialized", currentHead: head },
  });
  for (const candidate of [
    publication,
    { ...publication, runNumber: 3 },
    {
      ...publication,
      events: [...publication.events!, null],
    } as RetryCandidate,
  ])
    assert.deepEqual(
      routeImplementRequest(candidate, { task: task(["old"], head) }),
      { route: "recover-publication" },
    );
  for (const basis of ["question", "pre-existing", "setup"])
    assert.equal(
      routeImplementRequest(record(basis), { task: task() }).route,
      "retry",
    );
  assert.equal(
    routeImplementRequest(record("pre-existing"), {
      task: task(["old"], "b".repeat(40)),
    }).route,
    "retry",
  );
});

test("refuses a workflow-files-need-human record with or without a publication-started event, whatever new input arrives", () => {
  const refused = record("failed", {
    failedStage: "workflow-files-need-human",
  });
  const published = {
    ...refused,
    events: [
      { type: "publication-started", commit: head },
      { type: "task-ended" },
    ],
    implementationReport: {},
  } as RetryCandidate;
  for (const candidate of [refused, published]) {
    const decision = routeImplementRequest(candidate, {
      task: task(["old", "new"]),
    });
    assert.equal(decision.route, "refuse");
    assert.equal(decision.code, "workflow-files-need-human");
    assert.match(
      (decision as Refusal).message,
      /permanent and editing the issue does not lift it; a person publishes the retained commit, or opens a new issue\./,
    );
  }
});

test("retry refusals use fixed closed messages", () => {
  const cases: RefusalCase[] = [
    [
      "non-array events",
      record("question", { events: {} }),
      "unavailable-record",
    ],
    [
      "null event",
      record("question", { events: [null] }),
      "unavailable-record",
    ],
    ["running", record("question", { status: "running" }), "running"],
    [
      "human-review",
      record("question", { status: "human-review" }),
      "human-review",
    ],
    ["published", record("question", { status: "published" }), "published"],
    [
      "cleanup-unconfirmed",
      record("question", { cleanupError: "private error" }),
      "cleanup-unconfirmed",
    ],
    [
      "unavailable-record",
      record("question", { sourceAssociation: undefined }),
      "unavailable-record",
    ],
    [
      "correction-exhausted",
      record("question", { reasonKind: "correction-exhausted" }),
      "not-retryable",
    ],
    [
      "unrecognised status",
      record("question", { status: "completed" }),
      "not-retryable",
    ],
    [
      "needs-human saved before reason kinds",
      record("question", { reasonKind: undefined }),
      "not-retryable",
    ],
    [
      "unrecognised checks-failed kind",
      record("unknown-failures", { reasonKind: "constructor" }),
      "not-retryable",
    ],
    [
      "failed with publication activity",
      record("failed", { publication: { status: "published" } }),
      "not-retryable",
    ],
    [
      "failed with a reviewed history",
      record("failed", { history: [{ phase: "review" }] }),
      "not-retryable",
    ],
    [
      "failed saved without a run repository",
      record("failed", { runRepository: undefined }),
      "unavailable-record",
    ],
    [
      "abandoned with unconfirmed cleanup",
      record("failed", {
        events: [
          { type: "diagnostics-linked", runId },
          { type: "operator-abandoned" },
        ],
        cleanupError: "private error",
      }),
      "cleanup-unconfirmed",
    ],
    ["cap-reached", record("question", { runNumber: 3 }), "cap-reached"],
    ["no-new-input", record("question"), "no-new-input", task(["old"])],
    [
      "unknown-attribution",
      record("question", {
        status: "checks-failed",
        checkAttempts: [{ attribution: [{ attribution: "unknown" }] }],
      }),
      "not-retryable",
    ],
  ];
  for (const [label, saved, code, current = task()] of cases) {
    const result = routeImplementRequest(saved, {
      task: current,
    }) as Refusal;
    assert.equal(result.route, "refuse");
    assert.equal(result.code, code, label);
    assert.doesNotMatch(result.message, /\/Users\/|raw error|npm ci/);
  }
  const unchanged = routeImplementRequest(record("question"), {
    task: task(["old"]),
  }) as Refusal;
  assert.match(unchanged.message, /post a comment on the issue/);
});

test("a record that needs no new input routes to retry without a new comment", () => {
  const sourceGitDiff = { path: "/saved/diff", lines: 2 };
  const abandoned = [
    { type: "diagnostics-linked", runId },
    { type: "operator-abandoned" },
  ];
  const cases: Array<[string, RetryCandidate, string]> = [
    ["failed", record("failed"), "failed"],
    // The source-git-guard stop: dk_results #296.
    [
      "failed with sourceGitDiff",
      record("failed", { sourceGitDiff }),
      "failed",
    ],
    [
      "abandoned, saved failed",
      record("failed", { events: abandoned }),
      "failed",
    ],
    [
      "retried run that ended failed",
      record("failed", { runNumber: 2 }),
      "failed",
    ],
  ];
  for (const [label, saved, basis] of cases)
    assert.deepEqual(
      routeImplementRequest(saved, { task: task(["old"]) }),
      { route: "retry", basis },
      label,
    );
});

test("a record whose end needs new issue input refuses without a new comment, and retries with one", () => {
  const abandoned = [
    { type: "diagnostics-linked", runId },
    { type: "operator-abandoned" },
  ];
  for (const basis of ["correction-budget-spent", "unknown-failures"]) {
    for (const saved of [record(basis), record(basis, { events: abandoned })]) {
      // A moved main tip alone, and the factory's own run report, are not new input.
      for (const current of [
        task(["old"], "b".repeat(40)),
        task(["old", "<!-- software-factory-run-report:x -->"], "b".repeat(40)),
      ]) {
        const refused = routeImplementRequest(saved, {
          task: current,
        }) as Refusal;
        assert.equal(refused.route, "refuse", basis);
        assert.equal(refused.code, "no-new-input", basis);
        assert.match(refused.message, /post a comment on the issue/);
      }
      assert.deepEqual(
        routeImplementRequest(saved, { task: task(["old", "new"]) }),
        { route: "retry", basis },
        basis,
      );
    }
  }
});

test("the cap of 3 runs refuses every new basis, and publication recovery still comes first", () => {
  for (const basis of [
    "failed",
    "correction-budget-spent",
    "unknown-failures",
  ]) {
    const result = routeImplementRequest(record(basis, { runNumber: 3 }), {
      task: task(),
    }) as Refusal;
    assert.equal(result.code, "cap-reached", basis);
    assert.equal(
      routeImplementRequest(record(basis, { runNumber: 2 }), { task: task() })
        .route,
      "retry",
      basis,
    );
  }
  const recovery = record("failed", {
    events: [{ type: "publication-started", commit: head }],
    implementationReport: {},
    runRepository: { status: "initialized", currentHead: head },
  });
  assert.equal(
    routeImplementRequest(recovery, { task: task() }).route,
    "recover-publication",
  );
});
