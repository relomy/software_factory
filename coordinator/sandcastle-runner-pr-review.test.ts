// The turns of a pull request review (ADR 0019): a prose review with no result schema, the list of its findings, and,
// for a confirmed finding, a fix turn, all in one resumed session. Fake model turns; no real model.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { PROVIDERS } from "./agent-phase-harness.ts";
import { codexStreamError } from "./provider-stream-fixtures.ts";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import {
  dispositions,
  finding,
  FIXED,
  fixed,
  list,
  OLDER,
  PROSE,
  REWRITTEN,
  settled,
  withHarness,
} from "./sandcastle-runner-pr-review-harness.ts";

for (const provider of PROVIDERS)
  test(`${provider}: the first turn is prose with no result schema, and the first two prompts never mention fixing`, () =>
    withHarness(
      { provider, replies: [list(finding({ confirmed: false }))] },
      async (harness) => {
        const result = await harness.run();
        assert.doesNotMatch(harness.agents[0]!, /output-schema|json-schema/u);
        assert.match(
          harness.agents[1]!,
          /Review this change\. Your job is to find what is wrong with it\./u,
        );
        assert.doesNotMatch(
          harness.agents[1]!,
          /Now fix|Commit each fix|confirmedFindings/iu,
        );
        assert.doesNotMatch(harness.prompts[0]!, /\bfix|commit|push/iu);
        assert.equal(result.result, "reviewed");
        assert.equal(result.prReview, true);
        assert.equal(result.details, PROSE);
      },
    ));

const evidenceList = (evidence: unknown) =>
  block(
    JSON.stringify({
      result: "reviewed",
      findings: [finding({ confirmed: false })],
      screenshotEvidence: evidence,
    }),
  );

test("the evidence rung the list reports comes back in the review's result", () =>
  withHarness(
    {
      replies: [
        evidenceList({ rung: "stated-gap", reason: "no fixture for it" }),
      ],
    },
    async (harness) => {
      const result = await harness.run();
      assert.deepEqual(result.screenshotEvidence, {
        rung: "stated-gap",
        reason: "no fixture for it",
      });
    },
  ));

test("a list that reports no evidence rung leaves the result without one", () =>
  withHarness({ replies: [evidenceList(null)] }, async (harness) => {
    const result = await harness.run();
    assert.equal("screenshotEvidence" in result, false);
  }));

test("a finding that is not confirmed is never fixed, and a required one is saved as optional", () =>
  withHarness(
    { replies: [list(finding({ confirmed: false }))] },
    async (harness) => {
      const result = await harness.run();
      // The only turn after the list is the settle turn, which has no scripted reply and so fails.
      assert.equal(harness.prompts.length, 2);
      assert.match(harness.prompts[1]!, /Settle each suspicion/u);
      assert.equal(harness.lists.length, 1);
      const [saved] = result.findings as Array<Record<string, unknown>>;
      assert.equal(saved!.severity, "optional");
      assert.equal(saved!.confirmed, false);
      assert.equal(saved!.disposition, "unresolved");
    },
  ));

test("a confirmed finding is saved before the fix turn runs, and the fix turn gets only the confirmed findings", () =>
  withHarness(
    {
      replies: [
        list(finding(), finding({ title: "Just a hunch", confirmed: false })),
        settled({ number: 1, status: "blocked", reason: "Stuck." }),
        (moveHead) => {
          moveHead();
          return fixed({ number: 1, status: "fixed", commit: FIXED });
        },
      ],
    },
    async (harness) => {
      const result = await harness.run();
      assert.deepEqual(harness.order.slice(0, 5), [
        "list",
        "list-saved",
        "resume-2",
        "list-saved",
        "resume-3",
      ]);
      assert.equal(harness.lists.length, 2);
      assert.match(
        harness.prompts[2]!,
        /Now fix the confirmed findings listed below/u,
      );
      assert.match(
        harness.prompts[2]!,
        /1\. \[required, spec\] Retry never stops/u,
      );
      assert.doesNotMatch(harness.prompts[2]!, /Just a hunch/u);
      assert.deepEqual(dispositions(result), ["fixed", "unresolved"]);
      assert.equal(result.head, FIXED);
      assert.equal(
        (result.findings as Array<{ commit?: string }>)[0]!.commit,
        FIXED,
      );
    },
  ));

test("a fix reply that drops a finding leaves it unresolved, and one that adds a finding has the addition ignored", () =>
  withHarness(
    {
      replies: [
        list(finding(), finding({ title: "Second", line: 30 })),
        (moveHead) => {
          moveHead();
          return fixed(
            { number: 1, status: "fixed" },
            { number: 7, status: "fixed", reason: "invented" },
          );
        },
      ],
    },
    async (harness) => {
      const result = await harness.run();
      assert.equal((result.findings as unknown[]).length, 2);
      assert.deepEqual(dispositions(result), ["fixed", "unresolved"]);
      assert.equal(
        (result.findings as Array<{ reason?: string }>)[1]!.reason,
        "The fix turn did not report on it.",
      );
    },
  ));

test("a fix turn that leaves the finding unresolved keeps the reason and discards a commit that fixed nothing", () =>
  withHarness(
    {
      replies: [
        list(finding()),
        (moveHead) => {
          moveHead();
          return fixed({
            number: 1,
            status: "unresolved",
            reason: "Needs a product decision.",
          });
        },
      ],
    },
    async (harness) => {
      const result = await harness.run();
      assert.deepEqual(dispositions(result), ["unresolved"]);
      assert.equal(
        (result.findings as Array<{ reason?: string }>)[0]!.reason,
        "Needs a product decision.",
      );
      assert.equal(result.head, harness.head);
      assert.ok(harness.commands.includes(`git reset --hard ${harness.head}`));
    },
  ));

for (const [name, reply] of [
  ["fails", new Error("the model crashed")],
  ["gives an unusable reply", "no result at all"],
] as const)
  test(`a fix turn that ${name} has its commits discarded and every finding unresolved`, () =>
    withHarness(
      {
        replies: [
          list(finding()),
          (moveHead) => {
            moveHead();
            return reply;
          },
        ],
      },
      async (harness) => {
        const result = await harness.run();
        assert.deepEqual(dispositions(result), ["unresolved"]);
        assert.match(
          (result.findings as Array<{ reason?: string }>)[0]!.reason!,
          /Its changes were discarded\./u,
        );
        assert.equal(result.head, harness.head);
        assert.ok(
          harness.commands.includes(`git reset --hard ${harness.head}`),
        );
        assert.equal(harness.discards.length, 1);
      },
    ));

test("the run's own abort during the fix turn ends the phase instead of leaving the findings unresolved", () => {
  const controller = new AbortController();
  return withHarness(
    {
      replies: [
        list(finding()),
        () => {
          controller.abort();
          return new Error("aborted");
        },
      ],
    },
    async (current) => {
      await assert.rejects(current.run(controller.signal));
    },
  );
});

test("a fix turn that leaves uncommitted changes has its commits discarded", () =>
  withHarness(
    {
      replies: [
        list(finding()),
        (moveHead, status) => {
          moveHead();
          status(" M src/a.ts");
          return fixed({ number: 1, status: "fixed" });
        },
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.deepEqual(dispositions(result), ["unresolved"]);
      assert.match(
        (result.findings as Array<{ reason?: string }>)[0]!.reason!,
        /uncommitted changes/u,
      );
      assert.equal(result.head, current.head);
    },
  ));

test("a commit or changed file the first two turns leave is discarded before the fix turn, and the discard is recorded", () =>
  withHarness(
    {
      replies: [
        (moveHead, status) => {
          moveHead();
          status("?? scratch.txt");
          return list(finding({ confirmed: false }));
        },
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.deepEqual(current.discards, [
        { commits: [FIXED], files: ["scratch.txt"], after: "review" },
      ]);
      assert.equal(result.head, current.head);
      assert.ok(current.commands.includes("git clean -fd"));
    },
  ));

test("a list that is unusable after its correction fails the phase and keeps the first turn's prose", () =>
  withHarness(
    { replies: ["not a block", "still not a block"] },
    async (current) => {
      await assert.rejects(current.run());
      assert.equal(current.prompts.length, 2);
      assert.match(current.prompts[1]!, /list of findings could not be used/u);
      const work = current.evidence.flatMap((item) => JSON.stringify(item));
      assert.ok(work.length > 0);
    },
  ));

test("a list that cannot be read the first time is corrected once in the same session", () =>
  withHarness({ replies: ["no block", list()] }, async (current) => {
    const result = await current.run();
    assert.equal(result.result, "reviewed");
    assert.deepEqual(result.findings, []);
    assert.equal(current.prompts.length, 2);
  }));

test("a review that could not be made at all is blocked", () =>
  withHarness(
    {
      replies: [
        block(
          JSON.stringify({ result: "blocked", blocker: "No diff to read" }),
        ),
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.equal(result.result, "blocked");
      assert.equal(result.blocker, "No diff to read");
      assert.equal(result.details, PROSE);
    },
  ));

test("a first turn that wrote nothing is not a clean review", () =>
  withHarness({ prose: " \n", replies: [list()] }, async (current) => {
    await assert.rejects(current.run(), /wrote no review/u);
    assert.equal(current.prompts.length, 0);
  }));

test("a fix turn that rewrites the reviewed commits has its changes discarded", () =>
  withHarness(
    {
      replies: [
        list(finding()),
        (moveHead) => {
          moveHead(REWRITTEN);
          return fixed({ number: 1, status: "fixed" });
        },
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.deepEqual(dispositions(result), ["unresolved"]);
      assert.match(
        (result.findings as Array<{ reason?: string }>)[0]!.reason!,
        /rewrote the reviewed commits/u,
      );
      assert.equal(result.head, current.head);
    },
  ));

test("a review that leaves an older commit checked out is put back on the reviewed head", () =>
  withHarness(
    {
      replies: [
        (moveHead) => {
          moveHead(OLDER);
          return list();
        },
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.equal(result.head, current.head);
      assert.equal(current.discards.length, 1);
    },
  ));

test("what the first two turns leave is discarded when the list is unusable too", () =>
  withHarness(
    {
      replies: [
        (moveHead) => {
          moveHead();
          return "not a block";
        },
        "still not a block",
      ],
    },
    async (current) => {
      await assert.rejects(current.run());
      assert.equal(current.sandbox.head, current.head);
    },
  ));

test("the screenshot follow-up asks only for the screenshots, not for a result", () =>
  withHarness({ replies: ["Saved two.", list()] }, async (current) => {
    await current.run(undefined, {
      extraCorrection: async () => ({
        prompt: "Take them, then give one complete result.",
        capturePrompt: "Take them.",
      }),
    });
    assert.equal(current.prompts[0], "Take them.");
  }));

for (const provider of PROVIDERS) {
  test(`${provider}: a first turn that sends working messages posts only its final message, and the list turn resumes the same session`, () =>
    withHarness(
      {
        provider,
        messages: [
          "I'm adding a temporary log line to the fake.",
          "Now running the focused test.",
          PROSE,
        ],
        replies: [list(finding({ confirmed: false }))],
      },
      async (harness) => {
        const result = await harness.run();
        assert.equal(result.details, PROSE);
        assert.equal(harness.prompts.length, 2);
        assert.match(
          harness.prompts[0]!,
          /List the findings you already wrote/u,
        );
      },
    ));

  test(`${provider}: a first turn with working messages and no final message fails the phase`, () =>
    withHarness(
      {
        provider,
        messages: ["I'm adding a temporary log line to the fake.", ""],
        replies: [list()],
      },
      async (harness) => {
        await assert.rejects(harness.run(), /wrote no review/u);
        assert.equal(harness.prompts.length, 0);
      },
    ));
}

// `codex exec --json` documents an error event as unrecoverable, so a line like this one is not a case the writer
// documents. The test keeps that such a line, whatever it says, does not replace the review.
test("codex: an error line after the final message does not replace the review", () =>
  withHarness(
    {
      provider: "codex",
      messages: ["Now running the focused test.", PROSE],
      lastLine: codexStreamError("a stream error after the final message"),
      replies: [list(finding({ confirmed: false }))],
    },
    async (harness) => {
      assert.equal((await harness.run()).details, PROSE);
    },
  ));

// The `result` values the schema's `report` member allows.
const resultsOf = (schema: unknown) =>
  (
    schema as {
      properties: {
        report: {
          anyOf: Array<{ properties: { result: { enum: string[] } } }>;
        };
      };
    }
  ).properties.report.anyOf.flatMap((branch) => branch.properties.result.enum);

for (const provider of PROVIDERS)
  test(`${provider}: the list, settle and fix turns resume the first turn's session with their own result schema`, () =>
    withHarness(
      {
        provider,
        replies: [
          list(finding(), finding({ title: "A hunch", confirmed: false })),
          settled({ number: 1, status: "blocked", reason: "Stuck." }),
          (moveHead) => {
            moveHead();
            return fixed({ number: 1, status: "fixed", commit: FIXED });
          },
        ],
      },
      async (harness) => {
        await harness.run();
        assert.deepEqual(
          harness.resumed.map(({ sessionId }) => sessionId),
          ["sess-1", "sess-1", "sess-1"],
        );
        const flag = provider === "claude" ? "--resume" : "exec resume";
        for (const { command } of harness.resumed)
          assert.ok(
            command.includes(`${flag} 'sess-1'`) ||
              command.includes(`${flag}='sess-1'`),
            command,
          );
        assert.deepEqual(
          harness.resumed.map(({ schema }) => resultsOf(schema)),
          [["reviewed", "blocked"], ["settled"], ["fixed"]],
        );
        assert.deepEqual(harness.viaResume, []);
        // No prompt of these turns asks for a block.
        for (const prompt of harness.prompts)
          assert.doesNotMatch(prompt, /factory-result/u);
      },
    ));

for (const provider of PROVIDERS)
  test(`${provider}: an unusable list gets one correction turn that resumes the session with the list's schema and asks for no block`, () =>
    withHarness(
      {
        provider,
        replies: [
          block(JSON.stringify({ result: "reviewed", findings: "none" })),
          list(),
        ],
      },
      async (harness) => {
        await harness.run();
        assert.equal(harness.resumed.length, 2);
        assert.deepEqual(
          harness.resumed.map(({ command }) =>
            (provider === "claude"
              ? /--json-schema/u
              : /--output-schema/u
            ).test(command),
          ),
          [true, true],
        );
        assert.match(harness.prompts[1]!, /in its `report` member/u);
        assert.doesNotMatch(harness.prompts[1]!, /factory-result/u);
      },
    ));
