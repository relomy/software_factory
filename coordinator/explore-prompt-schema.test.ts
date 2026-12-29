// The Explore prompts against the exploration result schema: each variant's rendered member list names every required
// member, and its example, submitted as the report, passes the schema as written.
import assert from "node:assert/strict";
import test from "node:test";
import { schemaAccepts } from "./json-schema-subset-fixtures.ts";
import { buildPhasePrompt, context, task } from "./prompts-fixture.ts";
import {
  EXPLORATION_NULL_MEMBERS,
  phaseResultSchema,
} from "./result-schema.ts";

const FILED_BY =
  "Filed by factory_ops job `weekly-review` · Explore prompt: `architecture-review`";
const ORDINARY = {
  name: "ordinary Explore",
  body: "A plain request.",
  review: false,
};
const REVIEW_VARIANT = {
  name: "architecture review",
  body: FILED_BY,
  review: true,
};
const VARIANTS = [ORDINARY, REVIEW_VARIANT];

const schema = phaseResultSchema("exploration")!;
const branchSchema = (
  schema.properties as Record<string, { anyOf: { required: string[] }[] }>
).report!.anyOf[0]!;

const build = (body: string) =>
  buildPhasePrompt(
    "exploration",
    { ...task, input: { ...task.input, issue: { body } } },
    { ...context, evidenceDirectory: "/evidence", draftDirectory: "/drafts" },
    [],
  );

async function render(body: string) {
  const built = await build(body);
  let prompt = built.template;
  for (const [key, value] of Object.entries(built.arguments))
    prompt = prompt.replaceAll(`{{${key}}}`, String(value));
  return prompt;
}

// The example is the first line of JSON after the line that introduces it ("Example of ..."), whatever its first
// member is called. A finder keyed to a member name would miss a wrongly wrapped example instead of failing it
// against the schema.
function example(prompt: string): unknown {
  const lines = prompt.split("\n");
  const intro = lines.findIndex((line) => line.startsWith("Example of "));
  assert.notEqual(intro, -1, "the prompt introduces an example");
  const line = lines.slice(intro + 1).find((l) => l.startsWith("{"));
  assert.ok(
    line,
    "the prompt carries an example object after its introduction",
  );
  return JSON.parse(line);
}

for (const variant of VARIANTS) {
  test(`the ${variant.name} prompt names every member the schema requires`, async () => {
    const prompt = await render(variant.body);
    for (const member of branchSchema.required)
      assert.ok(prompt.includes(`\`${member}\``), `missing member ${member}`);
    assert.doesNotMatch(prompt, /\{\{resultMembers\}\}/u);
  });

  // The per-field bullets (`- name: guidance`) stay hand-written; each must still name a member this variant sends
  // with a value, so a renamed or removed member fails here instead of leaving a stale description.
  test(`the ${variant.name} prompt describes only members its schema has`, async () => {
    const { template } = await build(variant.body);
    const described = [...template.matchAll(/^- ([A-Za-z]+):/gmu)].map(
      (match) => match[1]!,
    );
    const nulls = variant.review
      ? EXPLORATION_NULL_MEMBERS.review
      : EXPLORATION_NULL_MEMBERS.ordinary;
    const members = branchSchema.required.filter(
      (member) => !nulls.includes(member),
    );
    assert.ok(described.length > 0, "the prompt describes its fields");
    for (const name of described)
      assert.ok(
        members.includes(name),
        `${name} is described but is no member of this variant's schema`,
      );
  });

  test(`the ${variant.name} prompt's example passes the schema as the report`, async () => {
    const report = example(await render(variant.body));
    const missing = branchSchema.required.filter(
      (member) => !Object.hasOwn(report as object, member),
    );
    assert.equal(
      schemaAccepts(schema, { report }),
      true,
      `the example fails the schema; members it lacks: ${missing.join(", ") || "none"}`,
    );
    assert.equal(
      schemaAccepts(schema, { report: { report } }),
      false,
      "a double-wrapped report is rejected",
    );
  });
}

test("the ordinary prompt says candidates and areasExamined are null, the review prompt the lead members", async () => {
  const ordinary = await render(VARIANTS[0]!.body);
  const review = await render(VARIANTS[1]!.body);
  assert.match(ordinary, /`candidates`, `areasExamined` must/u);
  assert.match(
    review,
    /`verdict`, `verdictReason`, `keyPoints`, `checksNotRun` must/u,
  );
});

test("the review prompt sets the readability rules for a candidate's problemAndEvidence", async () => {
  const review = await render(REVIEW_VARIANT.body);
  // Each rule as a whole sentence, so a changed or negated rule fails.
  for (const rule of [
    "Open with the problem and the proposed change, in two or three plain sentences, before any label or evidence.",
    "Then show the idea in whatever form makes it clearest: a table, before/after code sketch, call tree, Mermaid diagram or short list. Use prose if it is clearer.",
    "Use one main visual, and do not repeat it in prose.",
    "Keep paragraphs to three sentences.",
    "Support every claim about current code with `path:line`.",
  ])
    assert.ok(review.includes(rule), rule);
  // The evidence the prompt asked for before is still asked for.
  for (const kept of [
    "**Files**",
    "**Problem and evidence** (the friction, and the files, symbols and commits that show it)",
    "**Why it is strong** (the three criteria one by one: evidence of cost, deletion test, named payoff)",
    "**Dependency category**",
    "**Decision records**",
  ])
    assert.ok(review.includes(kept), kept);
});

test("the review prompt's example follows its own readability rules", async () => {
  const report = example(await render(REVIEW_VARIANT.body));
  assert.ok(
    typeof report === "object" &&
      report !== null &&
      "candidates" in report &&
      Array.isArray(report.candidates),
  );
  assert.equal(report.candidates.length, 1);
  for (const text of report.candidates.map(
    ({ problemAndEvidence }: { problemAndEvidence: string }) =>
      problemAndEvidence,
  )) {
    const sentences = (paragraph: string) =>
      paragraph.split(/[.!?](?=\s+[A-Z`*])/u).length;
    const opening = text.slice(0, text.indexOf("**Files**")).trim();
    assert.ok(opening, "the example opens before its first label");
    assert.ok(sentences(opening) <= 3, "the opening is two or three sentences");
    const rows = text
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .slice(2);
    for (const row of rows)
      assert.match(row, /^\| `[^`]+:\d+`/u, "each table row cites path:line");
    const named = ["Two", "Three", "Four", "Five"].findIndex((word) =>
      opening.startsWith(`${word} callers`),
    );
    if (named !== -1)
      assert.equal(
        rows.length,
        named + 2,
        "the table lists every caller named",
      );
    for (const paragraph of text.split("\n\n"))
      if (!/^[|`]/u.test(paragraph))
        assert.ok(sentences(paragraph) <= 3, paragraph);
  }
});
