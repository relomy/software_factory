// The turns of the implement run's review (ADR 0021): the issue's points listed before any code is read, the change
// checked against them, the findings, and a fix turn for a confirmed one, all in one resumed session after the standards
// review's own. Fake model turns; no real model.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { PROVIDERS } from "./agent-phase-harness.ts";
import { listedFindings, prReviewResult } from "./pr-review-result.ts";
import {
  finding,
  FIXED,
  fixed,
  list,
  settled,
  suspicion,
  withHarness,
} from "./sandcastle-runner-pr-review-harness.ts";
import { block } from "./sandcastle-runner-turn-fixtures.ts";

const POINTS = '1. "Retry stops when the token is revoked"';
const CHECK =
  "Point 1 is not met: a revoked token retries forever (src/a.ts:12).\nMet: 2, 3.";
const BASE = "2".repeat(40);
const PULL_REQUEST = {
  title: "feat: stop retries",
  body: "The retry loop stops.",
};
const CONTEXT = { startingCommit: BASE, pullRequest: PULL_REQUEST };
const DESCRIPTION = {
  prSummary: "Stops the retry loop.\n\n```text\nretry -> stop\n```",
  prEvidence: "The new test fails before and passes after.",
  prMergeDanger: "**Door:** two-way\n\n**Blast Radius:** retries",
};

for (const provider of PROVIDERS)
  test(`${provider}: the turns are list, check, findings, one session, and the first prompt holds the issue alone`, () =>
    withHarness(
      {
        provider,
        implement: true,
        prose: POINTS,
        replies: [CHECK, list(finding({ confirmed: false }))],
      },
      async (harness) => {
        const result = await harness.run(undefined, CONTEXT as never);
        assert.doesNotMatch(harness.agents[0]!, /output-schema|json-schema/u);
        // The first prompt: the issue and its discussion, then the instruction to list the points. No diff command
        // and no pull request description.
        assert.match(
          harness.agents[1]!,
          /List every point this issue asks for/u,
        );
        assert.match(harness.agents[1]!, /\{\{request\}\}/u);
        assert.doesNotMatch(
          harness.agents[1]!,
          /git diff|baseCommit|currentPr(?:Title|Body)|PR description/u,
        );
        assert.equal(harness.prompts.length, 2);
        assert.match(
          harness.prompts[0]!,
          /^Now check the change against your list: `git diff 2{40}\.\.\.HEAD`/u,
        );
        assert.match(harness.prompts[0]!, /npm test/u);
        assert.match(harness.prompts[0]!, /feat: stop retries/u);
        assert.match(harness.prompts[0]!, /The retry loop stops\./u);
        assert.match(harness.prompts[0]!, /try to show it is not met/u);
        assert.match(
          harness.prompts[1]!,
          /Add nothing new but the standards findings/u,
        );
        assert.doesNotMatch(harness.prompts[1]!, /Now fix|Commit each fix/u);
        assert.equal(result.result, "reviewed");
        assert.equal(result.prReview, true);
        // The text shown is the list, then the check.
        assert.equal(result.details, `${POINTS}\n\n${CHECK}`);
      },
    ));

test("nothing is fixed when nothing is confirmed, and there is no settle turn", () =>
  withHarness(
    {
      implement: true,
      replies: [CHECK, list(finding({ confirmed: false, title: "Unsettled" }))],
    },
    async (harness) => {
      const result = await harness.run(undefined, CONTEXT as never);
      assert.equal(harness.prompts.length, 2);
      assert.doesNotMatch(harness.prompts.join("\n"), /Settle each suspicion/u);
      const [saved] = result.findings as Array<Record<string, unknown>>;
      assert.equal(saved!.confirmed, false);
      assert.equal(saved!.severity, "optional");
      assert.equal(saved!.disposition, "unresolved");
    },
  ));

test("the findings prompt carries the standards review", () =>
  withHarness(
    { implement: true, replies: [CHECK, list()] },
    async (harness) => {
      await harness.run(undefined, CONTEXT as never);
      assert.match(
        harness.prompts[1]!,
        /<standards-review>\n[^\n]+\n<\/standards-review>/u,
      );
      assert.match(
        harness.prompts[1]!,
        /breach it reports becomes one confirmed `required` finding/u,
      );
      assert.match(
        harness.prompts[1]!,
        /Leave out each smell it marks \*\*leave\*\*/u,
      );
    },
  ));

test("a confirmed finding is saved, then fixed with the implement run's fix prompt, and a suspicion is not fixed", () =>
  withHarness(
    {
      implement: true,
      replies: [
        CHECK,
        list(finding(), suspicion()),
        (moveHead) => {
          moveHead();
          return fixed({ number: 1, status: "fixed", commit: FIXED });
        },
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, CONTEXT as never);
      assert.equal(harness.prompts.length, 3);
      assert.match(
        harness.prompts[2]!,
        /^Now fix the confirmed findings listed below on this branch\.\n\n1\. \[required, spec\] Retry never stops/u,
      );
      assert.doesNotMatch(harness.prompts[2]!, /A hunch/u);
      assert.match(
        harness.prompts[2]!,
        /Leave a standards finding unresolved, with the reason, when the code does not bear it out/u,
      );
      assert.match(harness.prompts[2]!, /## Merge Danger/u);
      assert.ok(harness.lists.length >= 1);
      assert.deepEqual(
        (result.findings as Array<{ disposition: string }>).map(
          (item) => item.disposition,
        ),
        ["fixed", "unresolved"],
      );
    },
  ));

test("a fix turn that fails leaves the findings unresolved and the review is still returned", () =>
  withHarness(
    {
      implement: true,
      replies: [CHECK, list(finding()), () => new Error("the model failed")],
    },
    async (harness) => {
      const result = await harness.run(undefined, CONTEXT as never);
      assert.equal(result.result, "reviewed");
      const [saved] = result.findings as Array<Record<string, unknown>>;
      assert.equal(saved!.disposition, "unresolved");
      assert.match(String(saved!.reason), /The fix turn failed/u);
    },
  ));

test("a fix reply that cannot be used is discarded and the findings stand unresolved", () =>
  withHarness(
    {
      implement: true,
      replies: [
        CHECK,
        list(finding()),
        (moveHead) => {
          moveHead();
          return "no result block";
        },
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, CONTEXT as never);
      const [saved] = result.findings as Array<Record<string, unknown>>;
      assert.equal(saved!.disposition, "unresolved");
      assert.match(String(saved!.reason), /could not be used/u);
      assert.ok(harness.commands.includes(`git reset --hard ${harness.head}`));
    },
  ));

test("what the first turns leave in the worktree is discarded and recorded", () =>
  withHarness(
    {
      implement: true,
      replies: [
        (moveHead, status) => {
          moveHead();
          status("?? scratch.txt");
          return CHECK;
        },
        list(),
      ],
    },
    async (harness) => {
      await harness.run(undefined, CONTEXT as never);
      assert.deepEqual(harness.discards, [
        { commits: [FIXED], files: ["scratch.txt"], after: "review" },
      ]);
    },
  ));

for (const [label, replies] of [
  ["a check that gives nothing", ["  ", list()]],
  ["a check that fails", [() => new Error("the model failed"), list()]],
  ["a findings turn with no block", [CHECK, "nothing usable", "still nothing"]],
  ["a findings turn that is not a list", [CHECK, block("{}"), block("{}")]],
] as Array<[string, Array<string | (() => Error)>]>)
  test(`${label} fails the review phase and keeps what was written`, () =>
    withHarness({ implement: true, replies }, async (harness) => {
      await assert.rejects(harness.run(undefined, CONTEXT as never));
    }));

test("a first turn that lists nothing fails the phase", () =>
  withHarness(
    { implement: true, prose: "  ", replies: [] },
    async (harness) => {
      await assert.rejects(
        harness.run(undefined, CONTEXT as never),
        /wrote no review/u,
      );
    },
  ));

test("a corrected description comes back with the result when no commit was needed", () =>
  withHarness(
    {
      implement: true,
      replies: [
        CHECK,
        list(
          finding({
            title: "The description claims a test",
            severity: "optional",
          }),
        ),
        fixed({ number: 1, status: "fixed" }).replace(
          '"outcomes"',
          `"prSummary":${JSON.stringify(DESCRIPTION.prSummary)},"prEvidence":${JSON.stringify(DESCRIPTION.prEvidence)},"prMergeDanger":${JSON.stringify(DESCRIPTION.prMergeDanger)},"outcomes"`,
        ),
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, CONTEXT as never);
      assert.equal(result.prSummary, DESCRIPTION.prSummary);
      assert.equal(result.prEvidence, DESCRIPTION.prEvidence);
      assert.equal(result.prMergeDanger, DESCRIPTION.prMergeDanger);
      const [saved] = result.findings as Array<Record<string, unknown>>;
      assert.equal(saved!.disposition, "fixed");
    },
  ));

test("a description that breaks the text rules gets one correction, and the corrected one is used", () =>
  withHarness(
    {
      implement: true,
      replies: [
        CHECK,
        list(finding()),
        (moveHead) => {
          moveHead();
          return block(
            JSON.stringify({
              result: "fixed",
              outcomes: [{ number: 1, status: "fixed", commit: FIXED }],
              ...DESCRIPTION,
              prSummary: "No sketch here.",
            }),
          );
        },
        block(
          JSON.stringify({
            result: "fixed",
            outcomes: [{ number: 1, status: "fixed", commit: FIXED }],
            ...DESCRIPTION,
          }),
        ),
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, CONTEXT as never);
      assert.equal(harness.prompts.length, 4);
      assert.match(
        harness.prompts[3]!,
        /The pull request text in your reply could not be used/u,
      );
      assert.equal(result.prSummary, DESCRIPTION.prSummary);
    },
  ));

test("a description that stays unusable keeps the old one and the finding stands unresolved, without failing the run", () =>
  withHarness(
    {
      implement: true,
      replies: [
        CHECK,
        list(finding({ title: "The description is wrong" })),
        fixed({ number: 1, status: "fixed" }).replace(
          '"outcomes"',
          `"prSummary":"no sketch","prEvidence":"x","prMergeDanger":"y","outcomes"`,
        ),
        fixed({ number: 1, status: "fixed" }).replace(
          '"outcomes"',
          `"prSummary":"still no sketch","prEvidence":"x","prMergeDanger":"y","outcomes"`,
        ),
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, CONTEXT as never);
      assert.equal(result.result, "reviewed");
      assert.equal(result.prSummary, undefined);
      const [saved] = result.findings as Array<Record<string, unknown>>;
      assert.equal(saved!.disposition, "unresolved");
      assert.match(String(saved!.reason), /old one stays/u);
    },
  ));

test("a code fix named by a short commit stays fixed when the description it came with is unusable", () =>
  withHarness(
    {
      implement: true,
      replies: [
        CHECK,
        list(finding()),
        (moveHead) => {
          moveHead();
          return fixed({
            number: 1,
            status: "fixed",
            commit: FIXED.slice(0, 8),
          }).replace(
            '"outcomes"',
            `"prSummary":"no sketch","prEvidence":"x","prMergeDanger":"y","outcomes"`,
          );
        },
        (moveHead) => {
          moveHead();
          return fixed({
            number: 1,
            status: "fixed",
            commit: FIXED.slice(0, 8),
          }).replace(
            '"outcomes"',
            `"prSummary":"still no sketch","prEvidence":"x","prMergeDanger":"y","outcomes"`,
          );
        },
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, CONTEXT as never);
      assert.equal(result.prSummary, undefined);
      const [saved] = result.findings as Array<Record<string, unknown>>;
      assert.equal(saved!.disposition, "fixed");
      assert.equal(saved!.commit, FIXED);
    },
  ));

test("the evidence rung the findings report comes back in the review's result", () =>
  withHarness(
    {
      implement: true,
      replies: [
        CHECK,
        block(
          JSON.stringify({
            result: "reviewed",
            findings: [finding({ confirmed: false })],
            screenshotEvidence: { rung: "isolated-render" },
          }),
        ),
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, CONTEXT as never);
      assert.deepEqual(result.screenshotEvidence, { rung: "isolated-render" });
    },
  ));

test("a blocked list ends the review as blocked with the text written so far", () =>
  withHarness(
    {
      implement: true,
      replies: [
        CHECK,
        block(JSON.stringify({ result: "blocked", blocker: "No issue." })),
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, CONTEXT as never);
      assert.equal(result.result, "blocked");
      assert.equal(result.blocker, "No issue.");
    },
  ));

test("a settle reply is never asked for", () =>
  withHarness(
    { implement: true, replies: [CHECK, list(suspicion())] },
    async (harness) => {
      await harness.run(undefined, CONTEXT as never);
      assert.equal(settled().length > 0, true);
      assert.equal(harness.prompts.length, 2);
    },
  ));

test("a required finding reported fixed with no commit stands unresolved, though the description was corrected", () =>
  withHarness(
    {
      implement: true,
      replies: [
        CHECK,
        list(
          finding(),
          finding({ title: "The description is wrong", severity: "optional" }),
        ),
        block(
          JSON.stringify({
            result: "fixed",
            outcomes: [
              { number: 1, status: "fixed" },
              { number: 2, status: "fixed" },
            ],
            ...DESCRIPTION,
          }),
        ),
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, CONTEXT as never);
      const [code, description] = result.findings as Array<
        Record<string, unknown>
      >;
      assert.equal(code!.disposition, "unresolved");
      assert.match(String(code!.reason), /made no commit/u);
      assert.equal(description!.disposition, "fixed");
      assert.equal(result.prSummary, DESCRIPTION.prSummary);
    },
  ));

test("each finding is credited to the commit its short id names, and a description fix to none", () => {
  const first = "a".repeat(40);
  const second = "b".repeat(40);
  const { findings } = prReviewResult({
    prose: CHECK,
    findings: listedFindings({
      findings: [finding(), finding(), finding({ severity: "optional" })],
    }),
    fix: {
      outcomes: new Map([
        [1, { number: 1, status: "fixed", commit: first.slice(0, 7) }],
        [2, { number: 2, status: "fixed", commit: second.slice(0, 7) }],
        [3, { number: 3, status: "fixed" }],
      ]),
      commits: [first, second],
      description: DESCRIPTION,
    },
  });
  assert.deepEqual(
    findings.map((item) => item.commit),
    [first, second, undefined],
  );
});

test("a required code fix with no commit named stays fixed when the description cannot be used", () => {
  const commit = "a".repeat(40);
  const { findings } = prReviewResult({
    prose: CHECK,
    findings: listedFindings({ findings: [finding()] }),
    fix: {
      outcomes: new Map([[1, { number: 1, status: "fixed" }]]),
      commits: [commit],
      descriptionFailure: "The description could not be used.",
    },
  });
  assert.equal(findings[0]!.disposition, "fixed");
  assert.equal(findings[0]!.commit, commit);
});

test("a description fix with no commit stands unresolved when the description cannot be used", () => {
  const { findings } = prReviewResult({
    prose: CHECK,
    findings: listedFindings({ findings: [finding({ severity: "optional" })] }),
    fix: {
      outcomes: new Map([[1, { number: 1, status: "fixed" }]]),
      commits: ["a".repeat(40)],
      descriptionFailure: "The description could not be used.",
    },
  });
  assert.equal(findings[0]!.disposition, "unresolved");
  assert.match(String(findings[0]!.reason), /description could not be used/u);
});

test("a corrected description does not make a standards finding fixed", () => {
  const { findings } = prReviewResult({
    prose: CHECK,
    findings: listedFindings({
      findings: [
        finding({ axis: "standards", severity: "optional" }),
        finding({ severity: "optional" }),
      ],
    }),
    fix: {
      outcomes: new Map([
        [1, { number: 1, status: "fixed" }],
        [2, { number: 2, status: "fixed" }],
      ]),
      commits: [],
      description: DESCRIPTION,
    },
  });
  assert.equal(findings[0]!.disposition, "unresolved");
  assert.match(String(findings[0]!.reason), /made no commit/u);
  assert.equal(findings[1]!.disposition, "fixed");
});

// The soak in #882 reads each turn's `source`: the list and the fix turn each save theirs, once.
test("the review saves one record for its list and one for its fix turn, each with its own read's source", () =>
  withHarness(
    {
      implement: true,
      replies: [
        CHECK,
        list(finding()),
        (moveHead) => {
          moveHead();
          return JSON.stringify({
            report: {
              result: "fixed",
              outcomes: [{ number: 1, status: "fixed", commit: FIXED }],
            },
          });
        },
      ],
    },
    async (harness) => {
      await harness.run(undefined, CONTEXT as never);
      const sources = harness.evidence.map(
        (item) =>
          (item as { resultRead?: { source?: string } }).resultRead?.source,
      );
      assert.deepEqual(sources.slice(-2), ["block", "envelope"]);
    },
  ));
