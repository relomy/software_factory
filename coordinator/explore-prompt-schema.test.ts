// The Explore prompts against the exploration result schema: each variant's rendered member list names every required
// member, and its example, submitted as the report, passes the schema as written.
import assert from "node:assert/strict";
import test from "node:test";
import { schemaAccepts } from "./json-schema-subset-fixtures.ts";
import { buildPhasePrompt, context, task } from "./prompts-fixture.ts";
import { phaseResultSchema } from "./result-schema.ts";

const FILED_BY =
  "Filed by factory_ops job `weekly-review` · Explore prompt: `architecture-review`";
const VARIANTS = [
  { name: "ordinary Explore", body: "A plain request.", review: false },
  { name: "architecture review", body: FILED_BY, review: true },
];

const schema = phaseResultSchema("exploration")!;
const branchSchema = (
  schema.properties as Record<string, { anyOf: { required: string[] }[] }>
).report!.anyOf[0]!;

async function render(body: string) {
  const built = await buildPhasePrompt(
    "exploration",
    { ...task, input: { ...task.input, issue: { body } } },
    { ...context, evidenceDirectory: "/evidence", draftDirectory: "/drafts" },
    [],
  );
  let prompt = built.template;
  for (const [key, value] of Object.entries(built.arguments))
    prompt = prompt.replaceAll(`{{${key}}}`, String(value));
  return prompt;
}

// The example is the one line that starts with a JSON object whose first member is `result`.
function example(prompt: string): unknown {
  const line = prompt.split("\n").find((l) => l.startsWith('{"result"'));
  assert.ok(line, "the prompt carries an example report object");
  return JSON.parse(line);
}

for (const variant of VARIANTS) {
  test(`the ${variant.name} prompt names every member the schema requires`, async () => {
    const prompt = await render(variant.body);
    for (const member of branchSchema.required)
      assert.ok(prompt.includes(`\`${member}\``), `missing member ${member}`);
    assert.doesNotMatch(prompt, /\{\{resultMembers\}\}/u);
  });

  test(`the ${variant.name} prompt's example passes the schema as the report`, async () => {
    const report = example(await render(variant.body));
    assert.equal(schemaAccepts(schema, { report }), true);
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
  assert.match(
    ordinary,
    /`candidates`, `areasExamined` must each be present with the value `null`/u,
  );
  assert.match(
    review,
    /`verdict`, `verdictReason`, `keyPoints`, `checksNotRun` must each be present with the value `null`/u,
  );
});
