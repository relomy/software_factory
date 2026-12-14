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

test("retry eligibility accepts the documented bases", () => {
  const cases: Case[] = [
    [record("needs-human", { reasonKind: "question" }), "question"],
    [record("failed", { reasonKind: "invalid-result" }), "failed"],
    [record("failed"), "failed"],
    ...(["correction-budget-spent", "unknown-failures"] as const).map(
      (reasonKind): Case => [
        record("checks-failed", { reasonKind }),
        reasonKind,
      ],
    ),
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
      { basis },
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
    [
      record("needs-human", { reasonKind: "correction-exhausted" }),
      "not-retryable",
    ],
    ...["final-checks", "publication-recovery-checks"].map(
      (failedStage): Case => [
        record("checks-failed", { failedStage }),
        "not-retryable",
      ],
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
      named,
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
        }),
      ).refusal,
      "not-retryable",
    );
  }
});

test("a checks-failed record with a saved reason kind is retried on the basis its kind names, not on its check facts", () => {
  const task = { input: { head: "b".repeat(40), comments: ["new"] } };
  const preExisting = {
    checkAttempts: [{ attribution: [{ attribution: "pre-existing" }] }],
  };
  const cases: Array<[RetryCandidate, string | undefined]> = [
    [record("checks-failed", { reasonKind: "pre-existing" }), "pre-existing"],
    [
      record("checks-failed", {
        failedStage: "setup",
        setupFailure,
        reasonKind: "setup-on-starting-commit",
      }),
      "setup",
    ],
    ...(["unknown-failures", "correction-budget-spent"] as const).map(
      (reasonKind): [RetryCandidate, string] => [
        record("checks-failed", { ...preExisting, reasonKind }),
        reasonKind,
      ],
    ),
  ];
  for (const [state, basis] of cases)
    assert.deepEqual(
      retryProblem(state, { task }),
      basis
        ? { basis }
        : {
            refusal: "not-retryable",
            message: "Saved status checks-failed is not retryable",
          },
      state.reasonKind,
    );
});

test("a saved setup kind is still refused unless setup failed on the starting commit, which the head still is, before any implementation completed", () => {
  const task = { input: { head: "b".repeat(40), comments: ["new"] } };
  const setupKind = {
    failedStage: "setup",
    setupFailure,
    reasonKind: "setup-on-starting-commit",
  };
  for (const extra of [
    { currentHead: "b".repeat(40) },
    { history: [{ phase: "implementation", status: "completed" }] },
    { setupFailure: { ...setupFailure, commit: "b".repeat(40) } },
  ])
    assert.deepEqual(
      retryProblem(record("checks-failed", { ...setupKind, ...extra }), {
        task,
      }),
      {
        refusal: "not-retryable",
        message: "Saved status checks-failed is not retryable",
      },
    );
});

test("a checks-failed record with an unrecognised reason kind is not retried, whatever its check facts", () => {
  const task = { input: { head: "b".repeat(40), comments: ["new"] } };
  for (const reasonKind of ["question", "constructor", null])
    assert.deepEqual(
      retryProblem(
        record("checks-failed", {
          checkAttempts: [{ attribution: [{ attribution: "pre-existing" }] }],
          reasonKind,
        }) as RetryCandidate,
        { task },
      ),
      {
        refusal: "not-retryable",
        message: "Saved status checks-failed is not retryable",
      },
      String(reasonKind),
    );
});

const NO_NEW_INPUT = {
  refusal: "no-new-input",
  message:
    "No new input to act on; post a comment on the issue, then reapply the label",
};
// The saved request has no comments. A moved main tip is `b`, a new comment is "new".
const moved = { input: { head: "b".repeat(40), comments: [] } };
const commented = { input: { head: "a".repeat(40), comments: ["new"] } };
const reportOnly = {
  input: {
    head: "a".repeat(40),
    comments: ["<!-- software-factory-run-report:run -->\nA run report"],
  },
};
// The factory's own refusal comment is not operator input: it must not unlock the retry it refused.
const refusalOnly = {
  input: {
    head: "a".repeat(40),
    comments: [
      "<!-- software-factory-request-refusal:task:unrecorded:no-new-input -->\nRefused",
    ],
  },
};

test("a record that ended failed, with or without a fault kind, retries without new input", () => {
  for (const state of [
    record("failed", { reasonKind: "invalid-result" }),
    // Saved before faults ended `failed`: still retried without new input, on the same basis.
    record("needs-human", { reasonKind: "invalid-result" }),
    record("failed"),
  ])
    for (const task of [moved, commented, reportOnly, { input: {} }])
      assert.deepEqual(retryProblem(state, { task }), { basis: "failed" });
});

test("a correction-budget-spent or unknown-failures record needs a new issue comment, not a moved main tip", () => {
  for (const reasonKind of [
    "correction-budget-spent",
    "unknown-failures",
  ] as const) {
    const state = record("checks-failed", { reasonKind });
    // A moved tip alone, the factory's own run report and refusal comment, unchanged comments and unreadable comments
    // do not count.
    for (const task of [
      moved,
      reportOnly,
      refusalOnly,
      { input: { head: "a".repeat(40), comments: [] } },
      { input: { head: "a".repeat(40) } },
      undefined,
    ])
      assert.deepEqual(retryProblem(state, { task }), NO_NEW_INPUT, reasonKind);
    assert.deepEqual(
      retryProblem(state, { task: commented }),
      { basis: reasonKind },
      reasonKind,
    );
  }
});

test("abandonment alone does not refuse a retry; the saved outcome decides", () => {
  const events = [...record().events, { type: "operator-abandoned" }];
  // A running record that was abandoned is saved failed.
  assert.deepEqual(
    retryProblem(record("failed", { events }), { task: moved }),
    {
      basis: "failed",
    },
  );
  // One that kept an ended outcome keeps that outcome's input rule.
  const budget = record("checks-failed", {
    reasonKind: "correction-budget-spent",
    events,
  });
  assert.deepEqual(retryProblem(budget, { task: moved }), NO_NEW_INPUT);
  assert.deepEqual(retryProblem(budget, { task: commented }), {
    basis: "correction-budget-spent",
  });
  assert.deepEqual(
    retryProblem(record("failed", { reasonKind: "invalid-result", events })),
    { basis: "failed" },
  );
  // Unconfirmed cleanup refuses first, abandoned or not.
  assert.equal(
    retryProblem(record("failed", { events, cleanupError: "unknown" })).refusal,
    "cleanup-unconfirmed",
  );
  // Abandonment does not lift a running, published or completed refusal.
  for (const status of ["running", "published", "human-review"])
    assert.equal(retryProblem(record(status, { events })).refusal, status);
});

test("a source-git-guard stop retries, while publication and review activity still refuse", () => {
  const sourceGitDiff = { path: "/saved/diff", lines: 3 };
  assert.deepEqual(retryProblem(record("failed", { sourceGitDiff })), {
    basis: "failed",
  });
  const refused = {
    refusal: "not-retryable",
    message: "The saved record has source changes or publication activity",
  };
  for (const extra of [
    { publication: { status: "published" } },
    { pullRequestReview: {} },
    { history: [{ phase: "review", status: "completed" }] },
    { events: [...record().events, { type: "publication-started" }] },
  ])
    assert.deepEqual(retryProblem(record("failed", extra)), refused);
});

test("the cap of 3 runs holds for every basis, and a retried run that ended failed retries below it", () => {
  const records = [
    record("failed", { reasonKind: "invalid-result" }),
    record("failed"),
    record("checks-failed", { reasonKind: "correction-budget-spent" }),
    record("checks-failed", { reasonKind: "unknown-failures" }),
  ];
  for (const state of records) {
    assert.deepEqual(
      retryProblem({ ...state, runNumber: 3 }, { task: commented }),
      { refusal: "cap-reached", message: "A task is limited to 3 total runs" },
      state.status,
    );
    assert.equal(
      retryProblem({ ...state, runNumber: 2 }, { task: commented }).refusal,
      undefined,
      state.status,
    );
  }
});
