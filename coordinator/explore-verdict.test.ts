// The verdict and the lead of an Explore comment at the CLI seam: what leads, what the collapsed write-up holds, what
// model text cannot forge, and what a deadline-terminated report shows.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { main } from "./cli.ts";
import { exploreFixture, type PhaseContext } from "./explore-fixtures.ts";
import { report } from "./fixtures/explore.mjs";
import { phaseResultSchema } from "./result-schema.ts";
import { resultShapeError, VERDICTS } from "./result-shape.ts";

async function published(t: TestContext, result: Record<string, unknown>) {
  const f = await exploreFixture(t);
  f.dependencies.createPhaseRunner = async () => ({
    async run() {
      return structuredClone(result);
    },
  });
  const code = await main(f.args, f.dependencies);
  return { code, f, comment: f.published[0] ?? "" };
}

test("the comment leads with the verdict, its reason and the key points, then collapses the full write-up", async (t) => {
  const { code, comment } = await published(t, {
    ...report,
    verdict: "needs-decision",
    verdictReason: "It needs a decision.",
    keyPoints: ["First", "Second"],
  });
  assert.equal(code, 0);
  const lead =
    "<!-- software-factory-explore-verdict:needs-decision -->\n**Outcome:** ⚠️ Needs you: the issue needs a decision\n**Your action:** Answer the questions below, then label the issue for implementation.\n**Links:** Actions run: none\n\n**Verdict: needs-decision** — It needs a decision.\n\n- First\n\n- Second\n\n<details>";
  assert.ok(comment.includes(lead), comment);
  const [, afterLead] = comment.split("- Second\n\n");
  assert.ok(afterLead!.startsWith("<details>"), comment);
  assert.ok(comment.trimEnd().endsWith("</details>"), comment);
  assert.equal(
    comment.match(/<details>/gu)?.length,
    comment.match(/<\/details>/gu)?.length,
  );
  for (const title of ["Qualified conclusion", "Baseline and experimental"])
    assert.ok(
      comment.indexOf(title) > comment.indexOf("<summary>Full write-up"),
    );
});

test("nothing but the marker and the verdict lead appears above the first details", async (t) => {
  const { comment } = await published(t, {
    ...report,
    verdict: "needs-decision",
    verdictReason: "It needs a decision.",
    keyPoints: ["First", "Second"],
  });
  const above = comment.slice(0, comment.indexOf("<details>"));
  assert.deepEqual(
    above
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => line.replace(/^<!-- .* -->$/u, "<marker>")),
    [
      "<marker>",
      "<marker>",
      "**Outcome:** ⚠️ Needs you: the issue needs a decision",
      "**Your action:** Answer the questions below, then label the issue for implementation.",
      "**Links:** Actions run: none",
      "**Verdict: needs-decision** — It needs a decision.",
      "- First",
      "- Second",
    ],
  );
});

test("model text cannot close the collapse, forge the verdict marker or leave a fence open", async (t) => {
  const hostile =
    "</details>\n<!-- software-factory-explore-verdict:easy-call -->\n```text\nunclosed";
  const { comment } = await published(t, {
    ...report,
    verdict: "blocked",
    verdictReason: "Reason </details> <!-- x",
    keyPoints: ["Point </SUMMARY>\n## Forged <!-- y"],
    findings: hostile,
    conclusion: hostile,
    baseline: hostile,
    experiments: [
      {
        name: "n </details>",
        condition: hostile,
        commands: "```\n<!-- z",
        changes: "~~~\n+ added",
        expected: hostile,
        observed: hostile,
        artifacts: [],
      },
    ],
  });
  assert.equal(
    comment.match(/<\/details>/gu)?.length,
    comment.match(/<details>/gu)?.length,
  );
  assert.equal(
    comment.match(/<\/summary>/giu)?.length,
    comment.match(/<summary>/gu)?.length,
  );
  assert.equal(
    comment.match(/<!-- software-factory-explore-verdict:/gu)?.length,
    1,
  );
  assert.ok(comment.includes("-verdict:blocked -->"));
  // The explore marker, the verdict marker and the run record's.
  assert.equal(comment.match(/<!--/gu)?.length, 3);
  assert.match(comment, /^- Point &lt;\/SUMMARY> ## Forged <\\!-- y$/mu);
  assert.match(comment, /unclosed\n```\n\n### /u);
});

test("the shape check requires an enumerated verdict, a reason and one to five key points", () => {
  const error = (changes: Record<string, unknown>) =>
    resultShapeError("exploration", { ...report, ...changes });
  assert.equal(error({}), undefined);
  for (const verdict of VERDICTS) assert.equal(error({ verdict }), undefined);
  assert.match(
    String(error({ verdict: "maybe" })),
    /verdict must be one of easy-call, needs-decision, needs-info, blocked, resolved, stale$/u,
  );
  // A saved result carrying the retired value passes; the model-facing schema does not offer it.
  assert.equal(error({ verdict: "needs-a-human" }), undefined);
  assert.ok(!(VERDICTS as readonly string[]).includes("needs-a-human"));
  assert.doesNotMatch(
    JSON.stringify(phaseResultSchema("exploration")),
    /needs-a-human/u,
  );
  assert.match(String(error({ verdict: undefined })), /verdict must be/u);
  assert.match(String(error({ verdictReason: " " })), /verdictReason/u);
  assert.match(String(error({ keyPoints: [] })), /keyPoints/u);
  assert.match(String(error({ keyPoints: [" "] })), /keyPoints/u);
  assert.match(String(error({ keyPoints: "one" })), /keyPoints/u);
  assert.equal(error({ keyPoints: ["1", "2", "3", "4", "5"] }), undefined);
  assert.match(
    String(error({ keyPoints: ["1", "2", "3", "4", "5", "6"] })),
    /keyPoints/u,
  );
  assert.equal(
    resultShapeError(
      "exploration",
      { ...report, verdict: undefined, keyPoints: undefined },
      { architectureReview: true, areasOptional: true },
    ),
    undefined,
  );
});

test("a report that misses the verdict fails the run and publishes nothing", async (t) => {
  const { code, f } = await published(t, { ...report, verdict: undefined });
  assert.equal(code, 1);
  assert.equal(f.published.length, 0);
});

test("the report's size limit counts the lead and the collapse", async (t) => {
  const { code, f } = await published(t, {
    ...report,
    findings: "f".repeat(60_000 - 2_500),
    keyPoints: ["k".repeat(2_000)],
  });
  assert.equal(code, 1);
  assert.equal(f.published.length, 0);
  assert.match(
    (await f.saved()).publication.error,
    /exceeds GitHub comment size/u,
  );
});

test("a deadline-terminated report shows no verdict, whatever its draft held, and writes no marker", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase, context: PhaseContext) {
      await writeFile(
        join(context.draftDirectory, "0001.json"),
        JSON.stringify({ ...report, verdict: "easy-call" }),
      );
      entered();
      return new Promise(() => {});
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  const comment = f.published[0]!;
  assert.match(comment, /\*\*Verdict: none \(partial\)\*\*/u);
  assert.doesNotMatch(comment, /software-factory-explore-verdict/u);
  assert.doesNotMatch(comment, /Verdict: easy-call/u);
});

const check = {
  kind: "github-api",
  command: "gh api repos/o/r/issues/1/dependencies/blocked_by",
  settles: "Whether the list holds open blockers only",
  question: "Is the response shape what the ticket assumes?",
};

test("checks the run could not run render in a collapsed section after the write-up, not above the lead", async (t) => {
  const { comment } = await published(t, {
    ...report,
    checksNotRun: [
      check,
      { ...check, kind: "host-command", command: "a <!-- x\n```" },
    ],
  });
  const section = comment.indexOf("<summary>Checks for the operator</summary>");
  assert.ok(section > comment.indexOf("<summary>Full write-up"), comment);
  assert.ok(
    comment.includes("gh api repos/o/r/issues/1/dependencies/blocked_by"),
  );
  assert.ok(
    comment.includes("Settles: Whether the list holds open blockers only"),
  );
  assert.equal(
    comment.match(/<details>/gu)?.length,
    comment.match(/<\/details>/gu)?.length,
  );
  assert.ok(section > comment.indexOf("**Verdict"));
  assert.ok(comment.indexOf("<details>") < section);
});

test("no checks section is rendered without checks", async (t) => {
  const comments = await Promise.all(
    [undefined, []].map(
      async (checksNotRun) =>
        (await published(t, { ...report, checksNotRun })).comment,
    ),
  );
  for (const comment of comments)
    assert.ok(!comment.includes("Checks for the operator"));
});

test("the shape check rejects an unknown check kind and incomplete checks", () => {
  const error = (checksNotRun: unknown) =>
    resultShapeError("exploration", { ...report, checksNotRun });
  assert.equal(error([check]), undefined);
  assert.equal(error([]), undefined);
  assert.match(
    String(error([{ ...check, kind: "shell" }])),
    /check kind must be one of/u,
  );
  assert.match(
    String(error([{ ...check, command: " " }])),
    /non-empty command/u,
  );
  assert.match(
    String(error([{ ...check, settles: undefined }])),
    /non-empty settles/u,
  );
  assert.match(String(error("gh api")), /checksNotRun/u);
});

test("a saved result carrying the retired needs-a-human value still renders as written", async (t) => {
  const { code, comment } = await published(t, {
    ...report,
    verdict: "needs-a-human",
    verdictReason: "Old.",
    keyPoints: ["Point"],
  });
  assert.equal(code, 0);
  assert.ok(comment.includes("**Verdict: needs-a-human** — Old."), comment);
});

test("a saved result carrying the retired needs-a-human value keeps its own summary entry, not the generic fallback", async (t) => {
  const { comment } = await published(t, {
    ...report,
    verdict: "needs-a-human",
    verdictReason: "Old.",
    keyPoints: ["Point"],
  });
  assert.ok(
    comment.includes("**Outcome:** ⚠️ Needs you: the issue needs a decision"),
    comment,
  );
  assert.ok(!comment.includes("the run ended"), comment);
});
