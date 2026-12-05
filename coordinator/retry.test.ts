import assert from "node:assert/strict";
import test from "node:test";
import { retryProblem } from "./retry.ts";
import type { RetryCandidate } from "./retry.ts";
import { record } from "./retry-fixture.ts";

type Case = [RetryCandidate, string];

const setupFailure = {
  command: "npm ci",
  exitCode: 1,
  timedOut: false,
  output: "",
  commit: "a".repeat(40),
};

test("retry eligibility accepts the three documented bases", () => {
  const cases: Case[] = [
    [record("needs-human", { reasonKind: "question" }), "question"],
    [
      record("checks-failed", {
        checkAttempts: [{ attribution: [{ attribution: "pre-existing" }] }],
      }),
      "pre-existing",
    ],
    [
      record("checks-failed", {
        failedStage: "setup",
        setupFailure,
      }),
      "setup",
    ],
    [
      record("checks-failed", {
        failedStage: "setup",
        setupFailure: {
          ...setupFailure,
          exitCode: null,
          timedOut: true,
          timeoutMs: 50,
        },
      }),
      "setup",
    ],
  ];
  for (const [state, basis] of cases)
    assert.deepEqual(
      retryProblem(state, {
        task: { input: { head: "b".repeat(40), comments: ["new"] } },
      }),
      { basis }
    );
});
test("retry eligibility refuses unsafe and unsupported saved states with stable codes", () => {
  const cases: Case[] = [
    [record("running"), "running"],
    [record("human-review"), "human-review"],
    [
      record("checks-failed", {
        events: [...record().events, { type: "publication-started" }],
      }),
      "not-retryable",
    ],
    [
      record("checks-failed", {
        events: [...record().events, { type: "operator-abandoned" }],
      }),
      "abandoned",
    ],
    [
      record("checks-failed", { cleanupError: "unknown" }),
      "cleanup-unconfirmed",
    ],
    ...["introduced", "unknown"].map((attribution): Case => [
      record("checks-failed", {
        checkAttempts: [{ attribution: [{ attribution }] }],
      }),
      "not-retryable",
    ]),
    [
      record("checks-failed", {
        checkAttempts: [
          {
            attribution: [
              { attribution: "pre-existing" },
              { attribution: "unknown" },
            ],
          },
        ],
      }),
      "not-retryable",
    ],
    // A reviewer's invalid PR text is refused for reaching review: retry-reason-kinds.test.ts.
    ...["correction-exhausted", "invalid-result"].map((reasonKind): Case => [
      record("needs-human", { reasonKind }),
      "not-retryable",
    ]),
    [record("failed"), "not-retryable"],
    ...["final-checks", "publication-recovery-checks"].map(
      (failedStage): Case => [
        record("checks-failed", { failedStage }),
        "not-retryable",
      ]
    ),
    [
      record("checks-failed", { runRepository: undefined }),
      "unavailable-record",
    ],
    [
      record("checks-failed", { sourceAssociation: undefined }),
      "unavailable-record",
    ],
    [
      record("needs-human", { reasonKind: "question", sourceAssociation: {} }),
      "unavailable-record",
    ],
    [
      record("needs-human", {
        reasonKind: "question",
        events: [...record().events, null],
      }),
      "unavailable-record",
    ],
    [record("checks-failed", { kind: "explore" }), "unavailable-record"],
    [
      record("checks-failed", { diagnosticsRunIds: [], events: [] }),
      "unavailable-record",
    ],
    [
      record("checks-failed", {
        diagnosticsRunIds: ["bad"],
        events: [{ type: "diagnostics-linked", runId: "bad" }],
      }),
      "unavailable-record",
    ],
    [record("published"), "published"],
  ];
  for (const [state, refusal] of cases)
    assert.equal(retryProblem(state).refusal, refusal);
});

test("a running, completed or published run is refused with its own wording", () => {
  for (const [status, message] of [
    ["running", "A running record cannot be retried"],
    ["human-review", "A completed run cannot be retried"],
    ["published", "A published run cannot be retried"],
  ])
    assert.deepEqual(retryProblem(record(status)), {
      refusal: status,
      message,
    });
});

test("an unrecognised, legacy or failed status, or an unrecognised needs-human reason kind, is refused as not retryable", () => {
  const task = { input: { head: "b".repeat(40), comments: ["new"] } };
  for (const [state, named] of [
    [record("completed"), "completed"],
    [record("constructor"), "constructor"],
    [{ ...record(), status: 3 }, "3"],
    [{ ...record(), status: undefined }, "unknown"],
    [record("triage"), "triage"],
    [record("readiness-complete"), "readiness-complete"],
    [record("failed"), "failed"],
    [record("needs-human"), "needs-human"],
    [record("needs-human", { reasonKind: "pre-existing" }), "needs-human"],
    [record("needs-human", { reasonKind: "constructor" }), "needs-human"],
  ] as const)
    assert.deepEqual(
      retryProblem(state as RetryCandidate, { task }),
      {
        refusal: "not-retryable",
        message: `Saved status ${named} is not retryable`,
      },
      named
    );
});

test("retry refuses malformed setup evidence", () => {
  for (const malformed of [
    true,
    [],
    {},
    { ...setupFailure, command: " " },
    { ...setupFailure, exitCode: 0 },
    { ...setupFailure, timedOut: true, timeoutMs: 50 },
    { ...setupFailure, timedOut: true, exitCode: null },
    { ...setupFailure, output: null },
    { ...setupFailure, commit: undefined },
    { ...setupFailure, commit: "b".repeat(40) },
  ]) {
    assert.equal(
      retryProblem(
        record("checks-failed", {
          failedStage: "setup",
          setupFailure: malformed,
        })
      ).refusal,
      "not-retryable"
    );
  }
});
