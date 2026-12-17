// The review prompt's audit description and result rules, checked against the result schema so they cannot drift.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { MAX_AUDIT_ROWS } from "./review-audit.ts";
import { phaseResultSchema } from "./result-schema.ts";
import { buildPhasePrompt, context, task } from "./prompts-fixture.ts";

type Schema = {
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
  for (const member of [
    "summary",
    "details",
    "findings",
    "criteria",
    "audit",
  ]) {
    assert.ok(reviewed.required!.includes(member), member);
    assert.match(template, new RegExp(`\`${member}\``, "u"));
  }
  for (const member of ["questions", "blocker"])
    assert.ok(
      !reviewed.properties![member],
      `${member} is not a reviewed member`,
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
    /Done when every finding has a disposition, every criterion has an evidence level, and every command you ran has an audit row/u,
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
