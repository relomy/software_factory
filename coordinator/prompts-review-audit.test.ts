// The review prompt's audit description and result rules, checked against the result schema so they cannot drift.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { MAX_AUDIT_ROWS } from "./review-audit.ts";
import { schemaAccepts } from "./json-schema-subset-fixtures.ts";
import { phaseResultSchema } from "./result-schema.ts";
import { buildPhasePrompt, context, task } from "./prompts-fixture.ts";

type Schema = {
  type?: string | string[];
  properties?: Record<string, Schema>;
  anyOf?: Schema[];
  required?: string[];
  items?: Schema;
  minItems?: number;
  pattern?: string;
  enum?: string[];
  maxItems?: number;
};

const review = async () =>
  (await buildPhasePrompt("review", task, context, [])).template;

// The review result's branch for `result`, read from the schema the model is held to.
const branchOf = (result: string): Schema => {
  const report = phaseResultSchema("review") as Schema;
  const branches = report.properties!.report!.anyOf!;
  const found = branches.find((branch) =>
    branch.properties!.result!.enum!.includes(result),
  );
  assert.ok(found, `a ${result} branch`);
  return found;
};

test("the prompt describes the audit and its six lists before the report section", async () => {
  const template = await review();
  const audit = template.indexOf("# AUDIT");
  assert.ok(audit > 0 && audit < template.indexOf("# REPORT"));
  const lists = Object.keys(
    branchOf("reviewed").properties!.audit!.properties!,
  );
  assert.equal(lists.length, 6);
  for (const list of lists)
    assert.match(template.slice(audit), new RegExp(`- \`${list}\``, "u"));
  assert.match(template, /at most 10 rows each/u);
  assert.equal(MAX_AUDIT_ROWS, 10);
  for (const list of ["commandsRun", "claims", "risks", "red"])
    assert.equal(
      branchOf("reviewed").properties!.audit!.properties![list]!.maxItems,
      MAX_AUDIT_ROWS,
    );
  assert.ok(
    template.indexOf("Output shape:") < template.indexOf("# CONTEXT"),
    "a pointer to the output shape tops the prompt",
  );
});

test("the prompt's stated result rules hold in the schema", async () => {
  const template = await review();
  assert.match(template, /Submit the result once/u);
  const blocked = branchOf("blocked");
  assert.ok(blocked.required!.includes("blocker"));
  assert.ok(blocked.properties!.blocker!.pattern);
  assert.match(template, /`blocked` result needs a non-blank `blocker`/u);
  assert.equal(branchOf("question").properties!.questions!.minItems, 1);
  assert.match(template, /`questions` with at least one item/u);
  const finding = branchOf("reviewed").properties!.findings!.items!;
  assert.ok(finding.properties!.path!.pattern);
  assert.match(template, /finding's `path` is non-blank/u);
  const reviewed = branchOf("reviewed");
  assert.ok(!reviewed.properties!.questions && !reviewed.properties!.blocker);
  assert.ok(
    branchOf("question").properties!.blocker,
    "question allows blocker",
  );
  assert.doesNotMatch(template, /belong to the other two results only/u);
});

test("the prompt names every required member of each result and every non-blank audit row member", async () => {
  const template = await review();
  const report = template.slice(template.indexOf("# REPORT"));
  for (const result of ["reviewed", "question", "blocked"]) {
    const branch = branchOf(result);
    for (const member of branch.required!)
      assert.ok(
        report.includes(`"${member}":`),
        `${result}: the report shapes give ${member}`,
      );
  }
  const audit = branchOf("reviewed").properties!.audit!;
  for (const [list, schema] of Object.entries(audit.properties!)) {
    const row = schema.items!;
    assert.deepEqual(
      row.required!.slice().sort(),
      Object.keys(row.properties!).sort(),
    );
    const blank = Object.entries(row.properties!)
      .filter(([, member]) => member.pattern)
      .map(([name]) => name);
    const bullet = template
      .split("\n")
      .find((line) => line.startsWith(`- \`${list}\`:`));
    assert.ok(bullet, `a bullet for ${list}`);
    for (const name of Object.keys(row.properties!))
      assert.ok(bullet.includes(`\`${name}\``), `${list} bullet names ${name}`);
    const stated = /Non-blank: ((?:`\w+`(?:, )?)+)\./u.exec(bullet);
    assert.deepEqual(
      stated ? [...stated[1]!.matchAll(/`(\w+)`/gu)].map((m) => m[1]) : [],
      blank,
      `${list} bullet states exactly its non-blank members`,
    );
  }
  // Each nullable member of a result is stated as null where the prompt shapes it.
  for (const result of ["reviewed", "question", "blocked"])
    for (const [name, member] of Object.entries(branchOf(result).properties!))
      if (Array.isArray(member.type) && member.type.includes("null"))
        assert.match(report, new RegExp(`"${name}":(?:null|\\[|")`, "u"), name);
});

test("the prompt's complete example satisfies the result schema the model is held to", async () => {
  const template = await review();
  const example = /````text\n(\{"report".+\})\n````/u.exec(template);
  assert.ok(example, "a complete example");
  assert.ok(
    schemaAccepts(
      phaseResultSchema("review") as Record<string, unknown>,
      JSON.parse(example[1]!),
    ),
  );
});

test("an unsure item is settled by running something, and a risk's probe is a recorded command", async () => {
  const template = await review();
  assert.doesNotMatch(template, /not a finding: mention it in `details`/u);
  assert.match(template, /run something that settles it/u);
  assert.match(
    template,
    /only when nothing available in this sandbox could settle it/u,
  );
  assert.match(template, /Reading a `file:line` is not a probe/u);
  assert.doesNotMatch(template, /or a `file:line` read/u);
  assert.match(template, /not verified, assumed, unverified or untested/u);
  assert.match(
    template,
    /Done when every finding has a disposition, every criterion has an evidence level, and every command that backs a finding, criterion, claim or risk has an audit row/u,
  );
});

test("the browser branch settles an unresolved check by a command or a barrier", async () => {
  const text = await readFile(
    new URL("./prompts/review-browser.md", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(text, /recorded as unverified/u);
  assert.match(text, /`couldNotRun` row/u);
});
