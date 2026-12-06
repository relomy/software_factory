import assert from "node:assert/strict";
import test from "node:test";
import { routeImplementRequest } from "./implement-routing.ts";
import type { RouteDecision } from "./implement-routing.ts";
import type { RetryCandidate, RetryTask } from "./retry.ts";

type Refusal = Extract<RouteDecision, { route: "refuse" }>;
type RefusalCase = [string, RetryCandidate, string, RetryTask?];

const head = "a".repeat(40);
const runId = "123e4567-e89b-12d3-a456-426614174000";
function record(
  basis: string,
  extra: Record<string, unknown> = {}
): RetryCandidate {
  return {
    taskId: "sample-task",
    status: basis === "question" ? "needs-human" : "checks-failed",
    ...(basis === "question" ? { reasonKind: "question" } : {}),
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
      { route: "recover-publication" }
    );
  for (const basis of ["question", "pre-existing", "setup"])
    assert.equal(
      routeImplementRequest(record(basis), { task: task() }).route,
      "retry"
    );
  assert.equal(
    routeImplementRequest(record("pre-existing"), {
      task: task(["old"], "b".repeat(40)),
    }).route,
    "retry"
  );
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
      "abandoned",
      record("question", { events: [{ type: "operator-abandoned" }] }),
      "abandoned",
    ],
    [
      "unavailable-record",
      record("question", { sourceAssociation: undefined }),
      "unavailable-record",
    ],
    [
      "not-retryable",
      record("question", { status: "failed" }),
      "not-retryable",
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
