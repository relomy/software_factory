// The settle turn of a pull request review (ADR 0019): each suspicion gets one answer between the list and the fix, in the
// review's own session. Fake model turns; no real model.
import assert from "node:assert/strict";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import {
  dispositions,
  finding,
  FIXED,
  fixed,
  list,
  settled,
  suspicion,
  withHarness,
} from "./sandcastle-runner-pr-review-harness.ts";

test("a review with no suspicion gets no settle turn", () =>
  withHarness({ replies: [list(finding())] }, async (current) => {
    await current.run();
    assert.equal(current.prompts.length, 2);
    assert.doesNotMatch(current.prompts[1]!, /Settle each suspicion/u);
  }));

test("a suspicion the settle turn confirms is fixed with the settle turn's severity, and the answer is kept", () =>
  withHarness(
    {
      replies: [
        list(
          finding({ title: "Proven already" }),
          suspicion({ severity: "required" }),
        ),
        settled({
          number: 1,
          status: "confirmed",
          severity: "required",
          reason: "A throwaway test failed.",
        }),
        (moveHead) => {
          moveHead();
          return fixed(
            { number: 1, status: "fixed", commit: FIXED },
            { number: 2, status: "unresolved", reason: "Too large." },
          );
        },
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.match(current.prompts[1]!, /Settle each suspicion below/u);
      assert.match(current.prompts[1]!, /1\. \[optional, spec\] A hunch/u);
      assert.doesNotMatch(current.prompts[1]!, /Proven already/u);
      assert.match(current.prompts[2]!, /2\. \[required, spec\] A hunch/u);
      assert.deepEqual(current.order.slice(0, 5), [
        "list",
        "list-saved",
        "resume-2",
        "list-saved",
        "resume-3",
      ]);
      const [first, second] = result.findings as Array<Record<string, unknown>>;
      assert.equal(first!.disposition, "fixed");
      assert.equal(second!.confirmed, true);
      assert.equal(second!.severity, "required");
      assert.equal(second!.disposition, "unresolved");
      assert.deepEqual(second!.settle, {
        status: "confirmed",
        reason: "A throwaway test failed.",
      });
    },
  ));

test("ruled-out and blocked suspicions never reach the fix turn", () =>
  withHarness(
    {
      replies: [
        list(
          finding(),
          suspicion({ title: "Ruled one" }),
          suspicion({ title: "Blocked one" }),
        ),
        settled(
          { number: 1, status: "ruled-out", reason: "Guarded at a.ts:3." },
          { number: 2, status: "blocked", reason: "No network." },
        ),
        (moveHead) => {
          moveHead();
          return fixed({ number: 1, status: "fixed" });
        },
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.doesNotMatch(current.prompts[2]!, /Ruled one|Blocked one/u);
      const found = result.findings as Array<{
        settle?: { status: string; reason?: string };
        confirmed: boolean;
      }>;
      assert.deepEqual(found[1]!.settle, {
        status: "ruled-out",
        reason: "Guarded at a.ts:3.",
      });
      assert.deepEqual(found[2]!.settle, {
        status: "blocked",
        reason: "No network.",
      });
      assert.equal(found[2]!.confirmed, false);
    },
  ));

test("suspicions that are all ruled out leave no fix turn", () =>
  withHarness(
    {
      replies: [
        list(suspicion()),
        settled({ number: 1, status: "ruled-out", reason: "Cannot happen." }),
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.equal(current.prompts.length, 2);
      assert.equal(current.lists.length, 1);
      assert.equal(result.head, current.head);
      assert.deepEqual(dispositions(result), ["unresolved"]);
    },
  ));

test("an answer for a number that was not asked about is ignored, and a missing answer stays a suspicion", () =>
  withHarness(
    {
      replies: [
        list(suspicion(), suspicion({ title: "Second hunch" })),
        settled(
          {
            number: 1,
            status: "confirmed",
            severity: "required",
            reason: "Ran it.",
          },
          {
            number: 9,
            status: "confirmed",
            severity: "required",
            reason: "Invented.",
          },
        ),
        (moveHead) => {
          moveHead();
          return fixed({ number: 1, status: "fixed" });
        },
      ],
    },
    async (current) => {
      const result = await current.run();
      const found = result.findings as Array<Record<string, unknown>>;
      assert.equal(found.length, 2);
      assert.equal(found[1]!.confirmed, false);
      assert.deepEqual(found[1]!.settle, { status: "unanswered" });
      assert.doesNotMatch(current.prompts[2]!, /Second hunch|Invented/u);
    },
  ));

for (const [name, reply] of [
  ["a crash", new Error("boom")],
  ["an unusable reply", "no block here"],
  [
    "a reply with another result",
    block(JSON.stringify({ result: "fixed", outcomes: [] })),
  ],
  [
    "a reply whose outcomes are not an array",
    block(JSON.stringify({ result: "settled", outcomes: "none" })),
  ],
] as const)
  test(`${name} in the settle turn leaves the suspicions as they were and the confirmed findings are still fixed`, () =>
    withHarness(
      {
        replies: [
          list(finding(), suspicion()),
          () => reply,
          (moveHead) => {
            moveHead();
            return fixed({ number: 1, status: "fixed" });
          },
        ],
      },
      async (current) => {
        const result = await current.run();
        assert.equal(current.prompts.length, 3);
        assert.match(
          current.prompts[2]!,
          /1\. \[required, spec\] Retry never stops/u,
        );
        assert.doesNotMatch(current.prompts[2]!, /A hunch/u);
        const found = result.findings as Array<Record<string, unknown>>;
        assert.equal(found[1]!.settle, undefined);
        assert.equal(found[1]!.confirmed, false);
        assert.deepEqual(dispositions(result), ["fixed", "unresolved"]);
      },
    ));

test("whatever the settle turn leaves is discarded and recorded before the fix turn", () =>
  withHarness(
    {
      replies: [
        list(suspicion()),
        (moveHead, status) => {
          moveHead();
          status("?? scratch.txt");
          return settled({ number: 1, status: "blocked", reason: "Stuck." });
        },
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.deepEqual(current.discards, [
        { commits: [FIXED], files: ["scratch.txt"], after: "settle" },
      ]);
      assert.equal(result.head, current.head);
    },
  ));

test("the settle turn is skipped when less than 10 minutes remain", () =>
  withHarness({ replies: [list(suspicion())] }, async (current) => {
    await current.run(undefined, { deadlineAt: Date.now() + 9 * 60_000 });
    assert.equal(current.prompts.length, 1);
  }));

test("the run's own abort during the settle turn ends the phase", () => {
  const controller = new AbortController();
  return withHarness(
    {
      replies: [
        list(suspicion()),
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

test("the list is saved before the settle turn, so an abort during it keeps the list", () => {
  const controller = new AbortController();
  return withHarness(
    {
      replies: [
        list(finding(), suspicion()),
        () => {
          controller.abort();
          return new Error("aborted");
        },
      ],
    },
    async (current) => {
      await assert.rejects(current.run(controller.signal));
      assert.equal(current.lists.length, 1);
    },
  );
});

test("the settle turn's raw model log is made private before the turns, like the fix turn's", () =>
  withHarness(
    {
      native: true,
      replies: [
        list(suspicion()),
        settled({ number: 1, status: "ruled-out", reason: "Cannot happen." }),
      ],
    },
    async (current) => {
      await current.run();
      const directory = join(current.runtimeDirectory, "diagnostics");
      const logs = (await readdir(directory)).filter((name) =>
        /-(settle|fix|repair|screenshots)\.raw\.log$/u.test(name),
      );
      assert.equal(logs.length, 4);
      for (const name of logs)
        assert.equal(
          // oxlint-disable-next-line eslint/no-await-in-loop -- A handful of files, read in turn.
          ((await stat(join(directory, name))).mode & 0o777).toString(8),
          "600",
        );
    },
  ));

test("the retake turn's raw model log is made private before the turns, like the fix turn's", () =>
  withHarness(
    {
      native: true,
      replies: [
        list(suspicion()),
        settled({ number: 1, status: "ruled-out", reason: "Cannot happen." }),
      ],
    },
    async (current) => {
      await current.run();
      const directory = join(current.runtimeDirectory, "diagnostics");
      const logs = (await readdir(directory)).filter((name) =>
        /-retake\.raw\.log$/u.test(name),
      );
      assert.equal(logs.length, 1);
      assert.equal(
        ((await stat(join(directory, logs[0]!))).mode & 0o777).toString(8),
        "600",
      );
    },
  ));

const GOOD = { number: 2, status: "ruled-out", reason: "Guarded at a.ts:3." };
for (const [name, bad] of [
  ["no reason", { number: 1, status: "ruled-out" }],
  ["a blank reason", { number: 1, status: "blocked", reason: "  " }],
  [
    "confirmed with no severity",
    { number: 1, status: "confirmed", reason: "Ran it." },
  ],
  [
    "confirmed with an unknown severity",
    { number: 1, status: "confirmed", severity: "grave", reason: "Ran it." },
  ],
  ["an unknown status", { number: 1, status: "maybe", reason: "Ran it." }],
] as const)
  test(`a malformed answer (${name}) leaves only its suspicion unanswered, and the valid answers count`, () =>
    withHarness(
      {
        replies: [
          list(suspicion(), suspicion({ title: "Second hunch" })),
          settled(bad, GOOD),
        ],
      },
      async (current) => {
        const result = await current.run();
        const found = fnd(result);
        assert.deepEqual(found[0]!.settle, { status: "unanswered" });
        assert.deepEqual(found[1]!.settle, {
          status: "ruled-out",
          reason: "Guarded at a.ts:3.",
        });
        assert.equal(current.prompts.length, 2);
      },
    ));

test("a malformed answer for a number, then a valid one for the same number, leaves the valid one", () =>
  withHarness(
    {
      replies: [
        list(suspicion()),
        settled(
          { number: 1, status: "blocked" },
          { number: 1, status: "ruled-out", reason: "Guarded." },
        ),
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.deepEqual(fnd(result)[0]!.settle, {
        status: "ruled-out",
        reason: "Guarded.",
      });
    },
  ));

test("a valid answer, then a malformed one for the same number, keeps the first", () =>
  withHarness(
    {
      replies: [
        list(suspicion()),
        settled(
          { number: 1, status: "ruled-out", reason: "Guarded." },
          { number: 1, status: "confirmed", reason: "No severity." },
        ),
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.equal(
        (fnd(result)[0]!.settle as { status: string }).status,
        "ruled-out",
      );
    },
  ));

const fnd = (result: Record<string, unknown>) =>
  result.findings as Array<Record<string, unknown>>;

// The soak in #882 counts reads by their `source`, so each turn saves its own, once: the list's read must not label
// the fix turn's record too.
const sourcesOf = (evidence: unknown[]) =>
  evidence.map(
    (item) => (item as { resultRead?: { source?: string } }).resultRead?.source,
  );
const envelope = (report: unknown) => JSON.stringify({ report });

test("a pull request review saves one record per turn, each with its own read's source", () =>
  withHarness(
    {
      replies: [
        list(suspicion()),
        envelope({
          result: "settled",
          outcomes: [
            {
              number: 1,
              status: "confirmed",
              severity: "required",
              reason: "Proven.",
            },
          ],
        }),
        (moveHead) => {
          moveHead();
          return envelope({
            result: "fixed",
            outcomes: [{ number: 1, status: "fixed", commit: FIXED }],
          });
        },
      ],
    },
    async (current) => {
      await current.run();
      // The first (prose) turn has no source.
      assert.deepEqual(sourcesOf(current.evidence), [
        undefined,
        "block",
        "envelope",
        "envelope",
      ]);
    },
  ));
