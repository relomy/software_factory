// The fix turn of a pull request review may correct the description when the coordinator says the text is still the
// factory's own (ADR 0019): the same three fields as the implement run's fix turn (ADR 0021). Fake model turns.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import {
  finding,
  FIXED,
  fixed,
  list,
  withHarness,
} from "./sandcastle-runner-pr-review-harness.ts";

const DESCRIPTION = {
  prSummary: "Stops the retry loop.\n\n```text\nretry -> stop\n```",
  prEvidence: "The new test fails before and passes after.",
  prMergeDanger: "**Door:** two-way\n\n**Blast Radius:** retries",
};
const withDescription = (outcomes: unknown[], fields = DESCRIPTION) =>
  block(JSON.stringify({ result: "fixed", ...fields, outcomes }));
const at = (prompts: readonly string[], index: number) => {
  const item = prompts.at(index);
  assert.ok(item !== undefined);
  return item;
};
const firstFinding = (result: Record<string, unknown>) => {
  const { findings } = result;
  assert.ok(Array.isArray(findings));
  const first: unknown = findings.at(0);
  assert.ok(isRecord(first));
  return first;
};
const ABOUT_DESCRIPTION = finding({
  title: "The description claims a test",
  severity: "optional",
});

test("a description the factory owns is offered to the fix turn, and a correction comes back with the result", () =>
  withHarness(
    {
      replies: [
        list(ABOUT_DESCRIPTION),
        withDescription([{ number: 1, status: "fixed" }]),
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, {
        descriptionCorrectable: true,
      });
      assert.match(at(harness.prompts, 1), /prSummary/u);
      assert.match(at(harness.prompts, 1), /## Summary/u);
      assert.doesNotMatch(
        at(harness.prompts, 1),
        /title or description, which you cannot edit/u,
      );
      assert.equal(result.prSummary, DESCRIPTION.prSummary);
      assert.equal(result.prEvidence, DESCRIPTION.prEvidence);
      assert.equal(result.prMergeDanger, DESCRIPTION.prMergeDanger);
      const saved = firstFinding(result);
      assert.equal(saved.disposition, "fixed");
      assert.equal(saved.commit, undefined);
    },
  ));

test("a description the factory does not own is not offered, and the prompt says it cannot be edited", () =>
  withHarness(
    {
      replies: [
        list(ABOUT_DESCRIPTION),
        withDescription([{ number: 1, status: "fixed" }]),
      ],
    },
    async (harness) => {
      const result = await harness.run();
      assert.match(
        at(harness.prompts, 1),
        /title or description, which you cannot edit/u,
      );
      assert.doesNotMatch(at(harness.prompts, 1), /prSummary/u);
      assert.equal(result.prSummary, undefined);
      const saved = firstFinding(result);
      assert.equal(saved.disposition, "unresolved");
    },
  ));

test("a correction that comes with a fix commit is kept with it", () =>
  withHarness(
    {
      replies: [
        list(finding()),
        (moveHead) => {
          moveHead();
          return withDescription([
            { number: 1, status: "fixed", commit: FIXED },
          ]);
        },
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, {
        descriptionCorrectable: true,
      });
      assert.equal(result.head, FIXED);
      assert.equal(result.prSummary, DESCRIPTION.prSummary);
    },
  ));

test("a description that breaks the text rules gets one correction turn, and then the old text stays", () =>
  withHarness(
    {
      replies: [
        list(ABOUT_DESCRIPTION),
        withDescription([{ number: 1, status: "fixed" }], {
          ...DESCRIPTION,
          prSummary: "No sketch.",
        }),
        withDescription([{ number: 1, status: "fixed" }], {
          ...DESCRIPTION,
          prSummary: "Still no sketch.",
        }),
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, {
        descriptionCorrectable: true,
      });
      assert.equal(harness.prompts.length, 3);
      assert.match(
        at(harness.prompts, 2),
        /The pull request text in your reply could not be used/u,
      );
      assert.equal(result.prSummary, undefined);
      const saved = firstFinding(result);
      assert.equal(saved.disposition, "unresolved");
      assert.match(String(saved.reason), /old one stays/u);
    },
  ));

test("a correction is dropped with the fix commits that are discarded", () =>
  withHarness(
    {
      replies: [
        list(finding()),
        (moveHead, status) => {
          moveHead();
          status(" M src/a.ts");
          return withDescription([
            { number: 1, status: "fixed", commit: FIXED },
          ]);
        },
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, {
        descriptionCorrectable: true,
      });
      assert.equal(result.prSummary, undefined);
      assert.equal(result.head, harness.head);
    },
  ));

test("a fix turn that reports no description leaves the result without one", () =>
  withHarness(
    {
      replies: [
        list(finding()),
        (moveHead) => {
          moveHead();
          return fixed({ number: 1, status: "fixed", commit: FIXED });
        },
      ],
    },
    async (harness) => {
      const result = await harness.run(undefined, {
        descriptionCorrectable: true,
      });
      assert.equal(result.prSummary, undefined);
    },
  ));
