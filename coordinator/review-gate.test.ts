// The review gate: a reviewer's structured findings and criteria decide whether the pull request is marked ready.
// Fake reviewer results through the run entry point; the fake tracker records what the operator would see.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  commit,
  environment,
  fakeTracker,
  options,
  prText,
  task,
} from "./final-review-fixture.ts";
import type { TrackerEvent } from "./final-review-fixture.ts";
import { commentAt } from "./final-review-calls-fixture.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { resultShapeError } from "./result-shape.ts";
import { assessReview } from "./review-evidence.ts";
import { checkBeforeMergingLines, reviewOutcome } from "./review-gate.ts";
import type { ReviewAudit } from "./review-audit.ts";
import type { ReviewCriterion } from "./review-findings.ts";
import {
  invalidReview,
  MODES,
  reviewerHead,
  run as runUnreadable,
} from "./unreadable-review-fixture.ts";

const finding = {
  axis: "spec",
  title: "Dedup is missing",
  path: "src/a.ts",
  line: 12,
  body: "Two identical requests create two comments.",
  severity: "required",
  disposition: "unresolved",
  reason: "Needs a decision on the key",
};
const covered = {
  criterion: "Posts one comment",
  evidence: "tested",
  location: "a.test.ts: posts one comment",
  redRun: {
    command: "npm test -- a.test.ts",
    exitCode: 1,
    reverted: "reverted src/a.ts to the base",
  },
};

// The review session's own record of `covered`'s red run, then its pass.
const sessionCommands = {
  provider: "claude" as const,
  commands: [
    { command: "npm test -- a.test.ts", exitCode: 1, error: true },
    { command: "npm test -- a.test.ts", exitCode: 0 },
  ],
};

async function run(review: Record<string, unknown>): Promise<{
  state: Awaited<ReturnType<typeof runTask>>;
  events: string[];
  comment: string;
}> {
  let result: Awaited<ReturnType<typeof runTask>> | undefined;
  let names: string[] = [];
  let comment = "";
  await environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    const runner = {
      async run(phase: string, context: PhaseContext) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        await context.captureEvidence!({ modelCommands: sessionCommands });
        return {
          result: "reviewed",
          reviewedHead: context.currentHead,
          head: context.currentHead,
          ...review,
        };
      },
    };
    result = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events)),
    );
    names = events.map((event) => (Array.isArray(event) ? event[0] : event));
    const at = names.indexOf("comment");
    if (at >= 0) comment = commentAt(events, at).body;
  });
  return { state: result!, events: names, comment };
}

test("a clean review marks the pull request ready and says there is nothing to check", async () => {
  const { state, events, comment } = await run({
    summary: "All good",
    findings: [],
    criteria: [covered],
  });
  assert.equal(state.status, "human-review");
  assert.ok(events.includes("ready"));
  assert.match(comment, /Check before merging/);
  // The fixture has no run repository to list the diff from, so the comment says that and nothing else.
  assert.doesNotMatch(comment, /Downgraded/);
  assert.deepEqual(comment.match(/^- Flagged.*$/gmu), [
    "- Flagged: the review returned no audit.",
  ]);
  assert.match(comment, /Not checked: could not list the diff's test files/);
});

test("a reviewed result without findings or criteria still records zero counts and no hold", async () => {
  for (const review of [
    { summary: "Fine" },
    { summary: "Fine", findings: [], criteria: [] },
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each run uses its own environment.
    const { state } = await run(review);
    assert.equal(state.status, "human-review");
    assert.deepEqual(state.reviewGate, {
      findings: 0,
      fixed: 0,
      fixes: [],
      requiredUnresolved: 0,
      optionalDeclined: 0,
      inferredDeferred: 0,
      downgradedTested: 0,
      unnamedBarriers: 0,
      allInferred: false,
      testFileCheck: "unlisted",
      auditMissing: 1,
      auditUnrecordedCommands: 0,
      auditUnchecked: 0,
      auditEmptyTables: 0,
      auditRefutedClaims: 0,
      auditUnresolvedDefects: 0,
      auditCouldNotRun: 0,
      auditRowsWithoutEvidence: 0,
      auditNoRedEvidence: 0,
      repairs: 0,
      held: false,
    });
  }
});

test("the gate counts the findings the review submitted and the ones it fixed", async () => {
  const optional = { ...finding, severity: "optional" };
  const fixed = { ...finding, disposition: "fixed" };
  const { state } = await run({
    summary: "Mixed",
    findings: [fixed, { ...fixed, title: "Other" }, optional, finding],
    criteria: [],
  });
  assert.deepEqual(state.reviewGate, {
    findings: 4,
    fixed: 2,
    fixes: [
      { severity: "required", mistakeType: null },
      { severity: "required", mistakeType: null },
    ],
    requiredUnresolved: 1,
    optionalDeclined: 0,
    inferredDeferred: 0,
    downgradedTested: 0,
    unnamedBarriers: 0,
    allInferred: false,
    testFileCheck: "unlisted",
    auditMissing: 1,
    auditUnrecordedCommands: 0,
    auditUnchecked: 0,
    auditEmptyTables: 0,
    auditRefutedClaims: 0,
    auditUnresolvedDefects: 0,
    auditCouldNotRun: 0,
    auditRowsWithoutEvidence: 0,
    auditNoRedEvidence: 0,
    repairs: 0,
    held: true,
  });
});

test("an unresolved required finding keeps the pull request draft and ends needs-human", async () => {
  const { state, events, comment } = await run({
    summary: "One problem left",
    findings: [finding],
    criteria: [covered],
  });
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "unresolved-findings");
  assert.equal(events.includes("ready"), false);
  assert.ok(events.includes("comment"));
  assert.match(comment, /Dedup is missing/);
  assert.match(comment, /src\/a\.ts:12/);
  assert.deepEqual(state.reviewGate, {
    findings: 1,
    fixed: 0,
    fixes: [],
    requiredUnresolved: 1,
    optionalDeclined: 0,
    inferredDeferred: 0,
    downgradedTested: 0,
    unnamedBarriers: 0,
    allInferred: false,
    testFileCheck: "unlisted",
    auditMissing: 1,
    auditUnrecordedCommands: 0,
    auditUnchecked: 0,
    auditEmptyTables: 0,
    auditRefutedClaims: 0,
    auditUnresolvedDefects: 0,
    auditCouldNotRun: 0,
    auditRowsWithoutEvidence: 0,
    auditNoRedEvidence: 0,
    repairs: 0,
    held: true,
  });
});

test("a missing criterion holds the pull request like an unresolved finding", async () => {
  const { state, events, comment } = await run({
    findings: [],
    criteria: [
      {
        criterion: "Refuses duplicates",
        evidence: "missing",
        location: "none",
        reason: "No test or code handles duplicates",
      },
    ],
  });
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "unresolved-findings");
  assert.equal(events.includes("ready"), false);
  assert.match(comment, /Refuses duplicates/);
});

test("an inferred criterion with a reason is ready and shown as deferred", async () => {
  const { state, events, comment } = await run({
    findings: [],
    criteria: [
      {
        criterion: "Posts after 15 minutes",
        evidence: "inferred",
        location: "src/a.ts:48",
        reason: "Only reachable through the scheduler clock",
      },
    ],
  });
  assert.equal(state.status, "human-review");
  assert.ok(events.includes("ready"));
  assert.match(comment, /Posts after 15 minutes/);
  assert.match(comment, /scheduler clock/);
  assert.equal(
    (state.reviewGate as { inferredDeferred: number }).inferredDeferred,
    1,
  );
});

test("a declined optional finding is ready and shown as declined with its reason", async () => {
  const { state, events, comment } = await run({
    findings: [
      {
        ...finding,
        severity: "optional",
        disposition: "declined",
        reason: "Not worth the churn",
      },
    ],
    criteria: [],
  });
  assert.equal(state.status, "human-review");
  assert.ok(events.includes("ready"));
  assert.match(comment, /Not worth the churn/);
});

test("a required finding marked declined is invalid after the resume: the run ends failed invalid-result and nothing is marked ready", async () => {
  const declined = { ...finding, disposition: "declined" };
  const result = { result: "reviewed", findings: [declined], criteria: [] };
  const rejection = resultShapeError("review", result);
  assert.match(String(rejection), /is required, so it cannot be declined/);
  const { state, saved, fake } = await runUnreadable(
    MODES["implementation run with writers"],
    invalidReview(reviewerHead, [JSON.stringify(result)], rejection),
  );
  assert.equal(state?.status, "failed");
  assert.equal(saved.reasonKind, "invalid-result");
  assert.ok(!fake.calls.includes("ready"));
  assert.ok(!fake.calls.includes("update"));
});

// The `unverified` level (#1214): `assessReview` decides the proof and saves it on the row; the gate reads the row.

const unverifiedRow = (extra: Partial<ReviewCriterion>): ReviewCriterion => ({
  criterion: "Runs in CI",
  evidence: "unverified",
  location: "-",
  reason: "no CI here",
  ...extra,
});
const auditWith = (part: Partial<ReviewAudit>): ReviewAudit => ({
  commandsRun: [],
  red: [],
  claims: [],
  risks: [],
  defects: [],
  couldNotRun: [],
  ...part,
});
const assessedRow = (row: ReviewCriterion, audit?: ReviewAudit) =>
  assessReview({ criteria: [row], ...(audit ? { audit } : {}) }).criteria[0];

test("unverified/sandbox is kept with a couldNotRun row whose error names a barrier, matched by normalized command", () => {
  const row = assessedRow(
    unverifiedRow({ barrier: "sandbox", command: "npm  run ci" }),
    auditWith({
      couldNotRun: [
        { command: "cd x && npm run ci", error: "needs network access" },
      ],
    }),
  );
  assert.equal(row?.evidence, "unverified");
  assert.equal(row?.unproven, undefined);
});

test("unverified/sandbox is kept with a failed commandsRun row whose output names what blocked it", () => {
  for (const result of ["failed", "error"] as const) {
    const row = assessedRow(
      unverifiedRow({ barrier: "sandbox", command: "npm run ci" }),
      auditWith({
        commandsRun: [
          {
            command: "npm run ci",
            result,
            output: "EPERM: operation not permitted",
          },
        ],
      }),
    );
    assert.equal(row?.evidence, "unverified");
    assert.equal(row?.proven, true);
  }
});

test("unverified/sandbox is proven by what an environment block looks like, in either audit row", () => {
  for (const text of [
    "permission denied",
    "sh: tsc: command not found",
    "EACCES: cannot open the socket",
    "getaddrinfo ENOTFOUND registry.example",
    "Could not resolve host: github.com",
    "connection refused",
    "missing credential: GH_TOKEN unset",
    "401 Unauthorized",
    "the sandbox blocks writes to .git",
    "needs network access",
    "needs a GitHub token",
    "network is unreachable",
    "blocked by the sandbox",
    "no Playwright browser in the sandbox",
    "No GitHub access to fetch the head",
    "gh is not authenticated",
    "Error: spawn docker ENOENT",
    "EROFS: read-only file system",
  ]) {
    const couldNotRun = assessedRow(
      unverifiedRow({ barrier: "sandbox", command: "npm run ci" }),
      auditWith({ couldNotRun: [{ command: "npm run ci", error: text }] }),
    );
    assert.equal(couldNotRun?.evidence, "unverified", text);
    assert.equal(couldNotRun?.proven, true, text);
    const failed = assessedRow(
      unverifiedRow({ barrier: "sandbox", command: "npm run ci" }),
      auditWith({
        commandsRun: [{ command: "npm run ci", result: "error", output: text }],
      }),
    );
    assert.equal(failed?.evidence, "unverified", text);
  }
});

test("unverified/sandbox is not proven by a real test failure, a skim or a failed row with no output", () => {
  for (const text of [
    "1 failing: expected 3 got 4",
    "1 failing: sandbox hook test",
    "expected network timeout handling: got 3",
    "AssertionError: expected 'sandbox' to equal 'host'",
    "not ok 3 - runs the command in the sandbox",
    "ENOENT: no such file or directory, open 'fixture.json'",
    "I only skimmed it",
    "Not run in this review",
    "",
  ]) {
    for (const audit of [
      auditWith({ couldNotRun: [{ command: "npm run ci", error: text }] }),
      auditWith({
        commandsRun: [
          { command: "npm run ci", result: "failed", output: text },
        ],
      }),
    ]) {
      const row = assessedRow(
        unverifiedRow({ barrier: "sandbox", command: "npm run ci" }),
        audit,
      );
      assert.equal(row?.evidence, "partial", text);
      assert.equal(row?.proven, undefined, text);
    }
  }
});

test("a model-supplied proven mark is ignored: the coordinator sets it only on a proven sandbox row", () => {
  const claimed = { barrier: "sandbox", command: "npm run ci", proven: true };
  const row = assessedRow(unverifiedRow(claimed));
  assert.equal(row?.evidence, "partial");
  assert.equal(row?.proven, undefined);
  const humanStep = assessedRow(
    unverifiedRow({ barrier: "human-step", proven: true }),
  );
  assert.equal(humanStep?.proven, undefined);
  assert.equal(reviewOutcome({ criteria: [row] }).held, true);
});

test("unverified/sandbox becomes partial with unproven when the row names no barrier, matches nothing or the run passed", () => {
  const audits = [
    auditWith({
      couldNotRun: [{ command: "npm run ci", error: "Not run in this review" }],
    }),
    auditWith({
      couldNotRun: [{ command: "other", error: "needs network" }],
    }),
    auditWith({
      commandsRun: [{ command: "npm run ci", result: "passed", output: "" }],
    }),
    undefined,
  ];
  for (const audit of audits) {
    const row = assessedRow(
      unverifiedRow({ barrier: "sandbox", command: "npm run ci" }),
      audit,
    );
    assert.equal(row?.evidence, "partial");
    assert.equal(row?.reason, "no CI here");
    assert.ok(row?.unproven);
  }
});

test("unverified/human-step is kept without a row; input is kept and holds; no barrier, an unknown one or no command is partial", () => {
  assert.equal(
    assessedRow(unverifiedRow({ barrier: "human-step" }))?.evidence,
    "unverified",
  );
  const input = assessReview({
    criteria: [unverifiedRow({ barrier: "input" })],
  });
  assert.equal(input.criteria[0]?.evidence, "unverified");
  assert.equal(reviewOutcome(input).held, true);
  for (const extra of [
    {},
    { barrier: "weather" },
    { barrier: "sandbox" },
  ] as const)
    assert.equal(assessedRow(unverifiedRow(extra))?.evidence, "partial");
});

test("the gate: partial, missing and wrong hold; a released unverified row alone does not; an unassessed one without a barrier does", () => {
  for (const evidence of ["partial", "missing", "wrong"] as const)
    assert.equal(
      reviewOutcome({ criteria: [unverifiedRow({ evidence })] }).held,
      true,
    );
  assert.equal(
    reviewOutcome({
      criteria: [unverifiedRow({ barrier: "human-step" })],
    }).held,
    false,
  );
  assert.equal(
    reviewOutcome({
      criteria: [unverifiedRow({ barrier: "sandbox", proven: true })],
    }).held,
    false,
  );
  // An unproven sandbox row holds on its own, so a review the coordinator never assessed cannot release one.
  assert.equal(
    reviewOutcome({ criteria: [unverifiedRow({ barrier: "sandbox" })] }).held,
    true,
  );
  assert.equal(reviewOutcome({ criteria: [unverifiedRow({})] }).held, true);
});

test("the shape check accepts unverified with barrier and command and the schema carries both members", () => {
  const criteria = [
    {
      criterion: "c",
      evidence: "unverified",
      location: "",
      reason: "r",
      redRun: null,
      barrier: "sandbox",
      command: "npm test",
    },
  ];
  assert.equal(
    resultShapeError("review", {
      result: "reviewed",
      summary: "s",
      findings: [],
      criteria,
    }),
    undefined,
  );
});

test("a row rewritten to partial shows as an unmet criterion with its unproven text, ahead of the Could not verify lines", () => {
  const review = assessReview({
    criteria: [
      unverifiedRow({ barrier: "human-step", criterion: "After merge" }),
      unverifiedRow({ barrier: "sandbox", command: "npm run ci" }),
    ],
    audit: auditWith({}),
  });
  const lines = checkBeforeMergingLines(review);
  assert.match(
    lines[0] ?? "",
    /^- Unmet criterion \(partial\): Runs in CI: no CI here \(not proven: .*`npm run ci`.*\)$/u,
  );
  assert.equal(
    lines[1],
    "- Could not verify (human-step): After merge: no CI here",
  );
});
