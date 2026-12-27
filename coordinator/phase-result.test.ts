// Normalization of a phase's result, one table per phase family (change, review, checks): every accepted `result`
// value and the shape each keeps, and the shapes it rejects. The seam is `normalizeResult`.
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeResult as normalizeResultByName } from "./phase-result.ts";

// `normalizeResult` takes a closed phase name by type; these tests also hand it phases the engine does not run, to pin
// the runtime rejection.
const normalizeResult = normalizeResultByName as (
  phase: string,
  value: { result: string },
  options?: { requirePullRequest?: boolean },
) => unknown;

const head = "a".repeat(40);
const reviewed = "b".repeat(40);
const prText = {
  prSummary: "Does a thing.\n\n```text\nsave\n```",
  prEvidence: "Tests.",
  prMergeDanger: "None.",
};
// What the coordinator renders from `prText`.
const prBody =
  "## Summary\n\nDoes a thing.\n\n```text\nsave\n```\n\n## Evidence\n\nTests.\n\n## Merge Danger\n\nNone.\n";

// A valid finding and criterion, and a variant of each (a `null` member is what a provider gives for a missing one).
const finding = (change: Record<string, unknown> = {}) => ({
  axis: "spec",
  title: "Dedup is missing",
  path: "src/a.ts",
  line: 12,
  body: "Two identical requests create two comments.",
  severity: "required",
  disposition: "fixed",
  reason: null,
  ...change,
});
const criterion = (change: Record<string, unknown> = {}) => ({
  criterion: "Posts one comment",
  evidence: "tested",
  location: "a.test.ts",
  reason: null,
  ...change,
});

interface Accepted {
  name: string;
  value: { result: string; [key: string]: unknown };
  expected: object;
  options?: { requirePullRequest?: boolean };
}
interface Rejected {
  name: string;
  value: unknown;
  message: string | RegExp;
  options?: { requirePullRequest?: boolean };
}

function tables(
  phase: string,
  accepted: Accepted[],
  rejected: Rejected[],
): void {
  for (const { name, value, expected, options } of accepted)
    test(`${phase}: accepts ${name}`, () => {
      // A `reviewed` result always carries its findings and criteria, empty when the reviewer left none.
      const kept =
        phase === "review" &&
        "result" in expected &&
        expected.result === "reviewed"
          ? { findings: [], criteria: [], ...expected }
          : expected;
      assert.deepEqual(
        normalizeResult(
          phase,
          value as { result: string },
          options as { requirePullRequest?: boolean },
        ),
        kept,
      );
    });
  for (const { name, value, message, options } of rejected)
    test(`${phase}: rejects ${name}`, () => {
      assert.throws(
        () => normalizeResult(phase, value as { result: string }, options),
        { message },
      );
    });
}

for (const phase of ["implementation", "correction"])
  tables(
    phase,
    [
      {
        name: "implemented with its head",
        value: { result: "implemented", head },
        expected: { result: "implemented", head },
      },
      {
        name: "implemented with only its non-empty narrative",
        value: {
          result: "implemented",
          head,
          summary: "Did it.",
          choices: ["A over B"],
          blocker: "Slow CI.",
          diffSummary: "ignored when implemented",
          findings: ["ignored"],
        },
        expected: {
          result: "implemented",
          head,
          summary: "Did it.",
          choices: ["A over B"],
          blocker: "Slow CI.",
        },
      },
      {
        name: "implemented with empty narrative fields dropped",
        value: { result: "implemented", head, summary: "", choices: [] },
        expected: { result: "implemented", head },
      },
      {
        name: "blocked without a head",
        value: { result: "blocked", blocker: "Hook rejects." },
        expected: { result: "blocked", blocker: "Hook rejects." },
      },
      {
        name: "blocked with the edited head and a diff summary",
        value: {
          result: "blocked",
          blocker: "Hook rejects.",
          head,
          diffSummary: "Edited two files.",
        },
        expected: {
          result: "blocked",
          blocker: "Hook rejects.",
          head,
          diffSummary: "Edited two files.",
        },
      },
      {
        name: "a question without a head",
        value: { result: "question", questions: ["Which?"] },
        expected: { result: "question", questions: ["Which?"] },
      },
      {
        name: "a question with context and the edited head",
        value: {
          result: "question",
          questions: ["Which?"],
          blocker: "Two are documented.",
          head,
        },
        expected: {
          result: "question",
          questions: ["Which?"],
          blocker: "Two are documented.",
          head,
        },
      },
      ...(phase === "implementation"
        ? [
            {
              name: "implemented with valid PR text when a pull request is required",
              value: {
                result: "implemented",
                head,
                prTitle: "feat: thing",
                ...prText,
              },
              expected: {
                result: "implemented",
                head,
                prTitle: "feat: thing",
                prBody,
              },
              options: { requirePullRequest: true },
            },
            {
              name: "invalid PR text as invalid-pr-text when a pull request is required",
              value: {
                result: "implemented",
                head,
                prTitle: "feat: thing",
                ...prText,
                prEvidence: "",
              },
              expected: {
                result: "invalid-pr-text",
                head,
                prTextError: "Result requires a non-empty prEvidence",
              },
              options: { requirePullRequest: true },
            },
            {
              name: "a multi-line PR title by keeping its first line, and records it",
              value: {
                result: "implemented",
                head,
                prTitle: "feat: thing\n\nmore text",
                ...prText,
              },
              expected: {
                result: "implemented",
                head,
                prTitle: "feat: thing",
                prBody,
                prTextNormalizations: ["prTitle: kept its first line only"],
              },
              options: { requirePullRequest: true },
            },
            {
              name: "a leftover issue-closing directive by stripping it, and records it",
              value: {
                result: "implemented",
                head,
                prTitle: "feat: thing",
                ...prText,
                prSummary: "Does a thing.\nCloses #5\n\n```text\nsave\n```",
              },
              expected: {
                result: "implemented",
                head,
                prTitle: "feat: thing",
                prBody,
                prTextNormalizations: [
                  'prSummary: stripped the issue-closing directive "Closes #5"',
                ],
              },
              options: { requirePullRequest: true },
            },
            {
              name: "a field that is only an issue-closing directive as invalid-pr-text",
              value: {
                result: "implemented",
                head,
                prTitle: "feat: thing",
                ...prText,
                prEvidence: "Fixes #5",
              },
              expected: {
                result: "invalid-pr-text",
                head,
                prTextError:
                  "Result requires a non-empty prEvidence after its issue-closing directives were removed",
              },
              options: { requirePullRequest: true },
            },
            {
              name: "a missing PR title as invalid-pr-text when a pull request is required",
              value: { result: "implemented", head, summary: "Did it." },
              expected: {
                result: "invalid-pr-text",
                head,
                prTextError: "Result requires a non-empty prTitle",
                summary: "Did it.",
              },
              options: { requirePullRequest: true },
            },
          ]
        : [
            {
              name: "implemented without PR text even when a pull request is required",
              value: { result: "implemented", head },
              expected: { result: "implemented", head },
              options: { requirePullRequest: true },
            },
          ]),
    ],
    [
      {
        name: "a review-only result",
        value: { result: "reviewed", head },
        message: `Unsupported ${phase} result: reviewed`,
      },
      {
        name: "an unknown result",
        value: { result: "done", head },
        message: `Unsupported ${phase} result: done`,
      },
      {
        name: "a non-object",
        value: "implemented",
        message: `${phase} phase must return a structured object`,
      },
      {
        name: "an array",
        value: [],
        message: `${phase} phase must return a structured object`,
      },
      {
        name: "implemented without a head",
        value: { result: "implemented" },
        message: `${phase} head must be a full 40- or 64-character lowercase Git object id`,
      },
      {
        name: "implemented with a short head",
        value: { result: "implemented", head: "abc123" },
        message: new RegExp(`^${phase} head must be a full 40- or 64`),
      },
      {
        name: "a question without questions",
        value: { result: "question" },
        message: `${phase} question result has no "questions" array`,
      },
      {
        name: "a question with an empty questions array",
        value: { result: "question", questions: [] },
        message: `${phase} questions is an empty array; a question needs at least one question`,
      },
      {
        name: "blocked without a blocker",
        value: { result: "blocked" },
        message: `${phase} blocked result needs a non-empty "blocker"`,
      },
      {
        name: "a question with a malformed head",
        value: { result: "question", questions: ["Which?"], head: "nope" },
        message: new RegExp(`^${phase} head must be a full 40- or 64`),
      },
      {
        name: "choices that are not an array",
        value: { result: "implemented", head, choices: "A" },
        message: `${phase} choices must be an array`,
      },
      {
        name: "choices with an empty string",
        value: { result: "implemented", head, choices: [""] },
        message: `${phase} choices must be a non-empty array of non-empty strings`,
      },
      {
        name: "a summary that is not a string",
        value: { result: "implemented", head, summary: 3 },
        message: `${phase} summary must be a string`,
      },
    ],
  );

tables(
  "review",
  [
    {
      name: "reviewed with a reviewed head, the head it left and its review text",
      value: {
        result: "reviewed",
        reviewedHead: reviewed,
        head,
        summary: "**No code changed**",
        details: "Correctness\n- fine",
        findings: [
          finding({
            disposition: "declined",
            severity: "optional",
            reason: "r",
            line: null,
          }),
        ],
        criteria: [criterion()],
        blocker: "ignored on a reviewed result",
      },
      expected: {
        result: "reviewed",
        head,
        reviewedHead: reviewed,
        summary: "**No code changed**",
        details: "Correctness\n- fine",
        findings: [
          {
            axis: "spec",
            title: "Dedup is missing",
            path: "src/a.ts",
            line: null,
            body: "Two identical requests create two comments.",
            severity: "optional",
            disposition: "declined",
            reason: "r",
          },
        ],
        criteria: [
          {
            criterion: "Posts one comment",
            evidence: "tested",
            location: "a.test.ts",
          },
        ],
      },
    },
    {
      name: "reviewed with a valid PR body",
      value: { result: "reviewed", reviewedHead: reviewed, ...prText },
      expected: { result: "reviewed", reviewedHead: reviewed, prBody },
    },
    {
      name: "reviewed with a stray prTitle by ignoring it",
      value: {
        result: "reviewed",
        reviewedHead: reviewed,
        prTitle: "ignored",
        ...prText,
      },
      expected: { result: "reviewed", reviewedHead: reviewed, prBody },
    },
    {
      name: "reviewed with only some of the PR text fields as a PR text error",
      value: {
        result: "reviewed",
        reviewedHead: reviewed,
        prSummary: "Does a thing.\n\n```text\nsave\n```",
      },
      expected: {
        result: "reviewed",
        reviewedHead: reviewed,
        prTextError: "Result requires a non-empty prEvidence",
      },
    },
    {
      name: "reviewed with a closing directive by stripping it, and records it",
      value: {
        result: "reviewed",
        reviewedHead: reviewed,
        ...prText,
        prMergeDanger: "None.\nresolves #9",
      },
      expected: {
        result: "reviewed",
        reviewedHead: reviewed,
        prBody,
        prTextNormalizations: [
          'prMergeDanger: stripped the issue-closing directive "resolves #9"',
        ],
      },
    },
    {
      name: "reviewed with the old prBody field alone, which is not PR text",
      value: {
        result: "reviewed",
        reviewedHead: reviewed,
        prBody: "## Summary\nx",
      },
      expected: { result: "reviewed", reviewedHead: reviewed },
    },
    {
      name: "blocked without a reviewed head",
      value: { result: "blocked", blocker: "Unresolved." },
      expected: { result: "blocked", blocker: "Unresolved." },
    },
    {
      name: "blocked with a reviewed head, a head and review text",
      value: {
        result: "blocked",
        blocker: "Unresolved.",
        reviewedHead: reviewed,
        head,
        summary: "s",
        details: "d",
      },
      expected: {
        result: "blocked",
        blocker: "Unresolved.",
        head,
        reviewedHead: reviewed,
        summary: "s",
        details: "d",
      },
    },
    {
      name: "a question without a reviewed head, with no blocker kept",
      value: {
        result: "question",
        questions: ["Which?"],
        blocker: "context",
        head,
        details: "d",
      },
      expected: {
        result: "question",
        head,
        details: "d",
        questions: ["Which?"],
      },
    },
    {
      name: "a bare question without a reviewed head",
      value: { result: "question", questions: ["Which?"] },
      expected: { result: "question", questions: ["Which?"] },
    },
    {
      name: "a question with a reviewed head, keeping the head and review text",
      value: {
        result: "question",
        questions: ["Which?"],
        reviewedHead: reviewed,
        head,
        summary: "s",
        details: "d",
      },
      expected: {
        result: "question",
        reviewedHead: reviewed,
        details: "d",
        summary: "s",
        questions: ["Which?"],
        head,
      },
    },
    {
      name: "a question with only a reviewed head",
      value: {
        result: "question",
        questions: ["Which?"],
        reviewedHead: reviewed,
      },
      expected: {
        result: "question",
        reviewedHead: reviewed,
        questions: ["Which?"],
      },
    },
  ],
  [
    {
      name: "the retired approved verdict",
      value: { result: "approved", reviewedHead: reviewed },
      message: "Unsupported review result: approved",
    },
    {
      name: "the retired blocking verdict",
      value: { result: "blocking", reviewedHead: reviewed, findings: ["f"] },
      message: "Unsupported review result: blocking",
    },
    {
      name: "a question with a malformed reviewed head",
      value: { result: "question", questions: ["Which?"], reviewedHead: "x" },
      message:
        "reviewed head must be a full 40- or 64-character lowercase Git object id",
    },
    {
      name: "reviewed without a reviewed head",
      value: { result: "reviewed" },
      message:
        "reviewed head must be a full 40- or 64-character lowercase Git object id",
    },
    {
      name: "reviewed with a malformed reviewed head",
      value: { result: "reviewed", reviewedHead: "x" },
      message:
        "reviewed head must be a full 40- or 64-character lowercase Git object id",
    },
    {
      name: "a finding with an unknown severity",
      value: { result: "reviewed", findings: [finding({ severity: "major" })] },
      message: /^review findings\[0\] severity must be one of/,
    },
    {
      name: "a required finding marked declined",
      value: {
        result: "reviewed",
        findings: [finding({ disposition: "declined", reason: "skip" })],
      },
      message: /^review findings\[0\] is required, so it cannot be declined/,
    },
    {
      name: "a finding with an unknown disposition",
      value: {
        result: "reviewed",
        findings: [finding({ disposition: "ignored" })],
      },
      message: /^review findings\[0\] disposition must be one of/,
    },
    {
      name: "an unresolved finding without a reason",
      value: {
        result: "reviewed",
        findings: [finding({ disposition: "unresolved", reason: null })],
      },
      message: "review findings[0] is unresolved and needs a non-empty reason",
    },
    {
      name: "a declined optional finding without a reason",
      value: {
        result: "reviewed",
        findings: [
          finding({
            severity: "optional",
            disposition: "declined",
            reason: " ",
          }),
        ],
      },
      message: "review findings[0] is declined and needs a non-empty reason",
    },
    {
      name: "a finding that is not an object",
      value: { result: "reviewed", findings: ["f"] },
      message: "review findings[0] must be an object",
    },
    {
      name: "findings that are not an array",
      value: { result: "reviewed", findings: "f" },
      message: "review findings must be an array",
    },
    {
      name: "an inferred criterion without a reason",
      value: {
        result: "reviewed",
        criteria: [criterion({ evidence: "inferred", reason: null })],
      },
      message: "review criteria[0] is inferred and needs a non-empty reason",
    },
    {
      name: "a missing criterion without a reason",
      value: {
        result: "reviewed",
        criteria: [criterion({ evidence: "missing" })],
      },
      message: "review criteria[0] is missing and needs a non-empty reason",
    },
    {
      name: "a criterion with an unknown evidence level",
      value: {
        result: "reviewed",
        criteria: [criterion({ evidence: "seen" })],
      },
      message: /^review criteria\[0\] evidence must be one of/,
    },
    {
      name: "a question without questions",
      value: { result: "question" },
      message: 'review question result has no "questions" array',
    },
    {
      name: "blocked without a blocker",
      value: { result: "blocked" },
      message: 'review blocked result needs a non-empty "blocker"',
    },
    {
      name: "blocked that also asks questions",
      value: { result: "blocked", blocker: "b", questions: ["q"] },
      message: /^review blocked result cannot carry "questions"/,
    },
    {
      name: "an implementation result",
      value: { result: "implemented", head },
      message: "Unsupported review result: implemented",
    },
    {
      name: "a checks result",
      value: { result: "passed" },
      message: "Unsupported review result: passed",
    },
    {
      name: "a non-object",
      value: null,
      message: "review phase must return a structured object",
    },
    {
      name: "details that are not a string",
      value: { result: "reviewed", details: 3 },
      message: "review details must be a string",
    },
    {
      name: "a malformed head on a reviewed result",
      value: { result: "reviewed", reviewedHead: reviewed, head: "x" },
      message:
        "review head must be a full 40- or 64-character lowercase Git object id",
    },
  ],
);

tables(
  "checks",
  [
    {
      name: "passed",
      value: { result: "passed" },
      expected: { result: "passed" },
    },
    {
      name: "failed with findings and diagnostics",
      value: {
        result: "failed",
        findings: ["lint"],
        diagnostics: ["line 3"],
        head,
      },
      expected: {
        result: "failed",
        findings: ["lint"],
        diagnostics: ["line 3"],
      },
    },
    {
      name: "empty findings and diagnostics arrays",
      value: { result: "passed", findings: [], diagnostics: [] },
      expected: { result: "passed", findings: [], diagnostics: [] },
    },
    {
      name: "diagnostics that are not an array, dropped",
      value: { result: "failed", diagnostics: "oops" },
      expected: { result: "failed" },
    },
  ],
  [
    {
      name: "a model-only result",
      value: { result: "implemented" },
      message: "Unsupported checks result: implemented",
    },
    {
      name: "an unknown result",
      value: { result: "skipped" },
      message: "Unsupported checks result: skipped",
    },
    {
      name: "a non-object",
      value: undefined,
      message: "checks phase must return a structured object",
    },
    {
      name: "findings that are not an array",
      value: { result: "failed", findings: "lint" },
      message: "check findings must be an array of non-empty strings",
    },
    {
      name: "findings with an empty string",
      value: { result: "failed", findings: [""] },
      message: "check findings must be an array of non-empty strings",
    },
    {
      name: "diagnostics with a non-string",
      value: { result: "failed", diagnostics: [3] },
      message: "check diagnostics must be an array of non-empty strings",
    },
  ],
);

test("normalizeResult rejects a phase that is not a run phase", () => {
  assert.throws(() => normalizeResult("deploy", { result: "passed" }), {
    message: "Unknown task phase: deploy",
  });
  assert.throws(
    () => normalizeResult("exploration", { result: "complete" }),
    (error: Error) =>
      /^exploration requires non-empty question$/.test(error.message),
  );
});

test("a reviewed result keeps a valid screenshot evidence rung, and anything else reads as the fixture route", () => {
  const review = (screenshotEvidence: unknown) =>
    normalizeResult("review", {
      result: "reviewed",
      reviewedHead: "1".repeat(40),
      findings: [],
      criteria: [],
      screenshotEvidence,
    } as never) as { screenshotEvidence?: unknown };
  assert.deepEqual(
    review({ rung: "stated-gap", reason: "no empty-state fixture" })
      .screenshotEvidence,
    { rung: "stated-gap", reason: "no empty-state fixture" },
  );
  assert.deepEqual(
    review({ rung: "isolated-render", reason: null }).screenshotEvidence,
    {
      rung: "isolated-render",
    },
  );
  for (const bad of [
    undefined,
    null,
    "gap",
    { rung: "elsewhere" },
    { rung: "fixture-route" },
  ])
    assert.equal(review(bad).screenshotEvidence, undefined);
});
