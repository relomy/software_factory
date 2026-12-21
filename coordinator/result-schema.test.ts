// The provider schema of each phase is generated from the definitions `resultShapeError` reads, so the two cannot name
// different shapes. These tests are the guard: a schema-valid result must always pass the shape check, and every
// result the shape check allows for a phase has a schema branch.
import assert from "node:assert/strict";
import test from "node:test";
import { schemaAccepts } from "./json-schema-subset-fixtures.ts";
import {
  RESULT_ENVELOPE_KEY,
  phaseResultSchema,
  unwrapReport,
} from "./result-schema.ts";
import { MODEL_RESULTS, resultShapeError } from "./result-shape.ts";

const PR_TEXT = {
  prSummary: "Change\n\n```text\nsave\n```",
  prEvidence: "Before and after",
  prMergeDanger: "Door and scope",
};
const EXPERIMENT = {
  name: "n",
  condition: "c",
  commands: "cmd",
  changes: "none",
  expected: "e",
  observed: "o",
  artifacts: ["notes/a.txt"],
};
const EXPLORATION = {
  candidates: [
    {
      title: "t",
      problemAndEvidence: "p",
      options: [
        { option: "o", tradeOffs: "t" },
        { option: "o", tradeOffs: "t" },
      ],
      openQuestions: "q",
    },
  ],
  areasExamined: ["a"],
  question: "q",
  reproduction: "r",
  findings: "f",
  competingExplanations: "c",
  solutions: "s",
  nextAction: "n",
  verdict: "easy-call",
  verdictReason: "r",
  keyPoints: ["k"],
  checksNotRun: [
    { kind: "github-api", command: "gh api x", settles: "s", question: "q" },
  ],
  limitations: "l",
  conclusion: "c",
  baseline: "b",
  missingEvidence: "m",
  experiments: [EXPERIMENT],
};

// One minimal, schema-valid report for each result of each phase, as a provider returns it (nulls for what it left out).
const EXAMPLES: Record<string, Record<string, Record<string, unknown>>> = {
  implementation: {
    implemented: {
      result: "implemented",
      summary: "Done",
      choices: null,
      prTitle: "fix: x",
      ...PR_TEXT,
    },
    question: { result: "question", questions: ["Which?"], blocker: null },
    blocked: { result: "blocked", blocker: "Stuck" },
  },
  correction: {
    implemented: {
      result: "implemented",
      summary: "Done",
      choices: ["a"],
    },
    question: { result: "question", questions: ["Which?"], blocker: "ctx" },
    blocked: { result: "blocked", blocker: "Stuck" },
  },
  review: {
    reviewed: {
      result: "reviewed",
      summary: "ok",
      details: "all",
      findings: [
        {
          axis: "spec",
          title: "Missing guard",
          path: "src/a.ts",
          line: 3,
          body: "No guard for empty input.",
          severity: "required",
          disposition: "fixed",
          reason: null,
        },
      ],
      criteria: [
        {
          criterion: "Rejects empty input",
          evidence: "tested",
          location: "a.test.ts: rejects empty input",
          reason: null,
          redRun: {
            command: "npm test",
            exitCode: 1,
            reverted: "removed the guard",
          },
          barrier: null,
          command: null,
        },
      ],
      audit: {
        commandsRun: [{ command: "npm test", result: "passed", output: "ok" }],
        red: [{ testFile: "a.test.ts", command: "npm test", output: "failed" }],
        claims: [
          { claim: "adds a guard", verdict: "verified", evidence: "a.ts:3" },
        ],
        risks: [
          {
            risk: "empty input at a.ts:3",
            probe: "a.ts:3",
            outcome: "guarded",
          },
        ],
        defects: [],
        couldNotRun: [],
      },
      testFilesRead: ["a.test.ts"],
      screenshotEvidence: { rung: "stated-gap", reason: "no fixture" },
      ...PR_TEXT,
    },
    question: {
      result: "question",
      questions: ["Which?"],
      blocker: null,
      summary: null,
      details: null,
    },
    blocked: {
      result: "blocked",
      blocker: "Stuck",
      summary: null,
      details: "d",
    },
  },
  exploration: {
    complete: { result: "complete", ...EXPLORATION },
    inconclusive: { result: "inconclusive", ...EXPLORATION },
  },
};

const wrap = (report: unknown) => ({ [RESULT_ENVELOPE_KEY]: report });

// Every value one step from `value`: each member dropped, replaced by each kind of wrong value or an empty or blank
// string, an extra member added, and each array item treated the same way.
function mutations(value: unknown): unknown[] {
  const found: unknown[] = [null, 7, true, "", " ", "x", [], {}, [""], [7]];
  if (Array.isArray(value)) {
    value.forEach((item: unknown, index) => {
      for (const changed of mutations(item)) {
        const copy = [...(value as unknown[])];
        copy[index] = changed;
        found.push(copy);
      }
      found.push(value.filter((_, at) => at !== index));
    });
  } else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    found.push({ ...record, extra: "x" });
    for (const key of Object.keys(record)) {
      found.push(
        Object.fromEntries(Object.entries(record).filter(([n]) => n !== key)),
      );
      for (const changed of mutations(record[key]))
        found.push({ ...record, [key]: changed });
    }
  }
  return found;
}

for (const [phase, results] of Object.entries(EXAMPLES)) {
  const schema = phaseResultSchema(phase)!;

  test(`the ${phase} schema names every result the shape check allows, and no other`, () => {
    assert.deepEqual(
      Object.keys(results).sort(),
      [...MODEL_RESULTS[phase as keyof typeof MODEL_RESULTS]].sort(),
    );
    for (const [name, report] of Object.entries(results)) {
      assert.equal(schemaAccepts(schema, wrap(report)), true, name);
      const read = unwrapReport(wrap(report));
      assert.ok("result" in read, name);
      assert.equal(resultShapeError(phase, read.result), undefined, name);
    }
    assert.equal(
      schemaAccepts(
        schema,
        wrap({ ...Object.values(results)[0], result: "bogus" }),
      ),
      false,
    );
  });

  test(`a schema-valid ${phase} report always passes the shape check, whatever one step changes`, () => {
    let schemaValid = 0;
    let rejected = 0;
    for (const [name, report] of Object.entries(results)) {
      for (const changed of mutations(report)) {
        const value = wrap(changed);
        if (!schemaAccepts(schema, value)) {
          rejected += 1;
          continue;
        }
        schemaValid += 1;
        const read = unwrapReport(value);
        assert.ok(
          "result" in read,
          `${name}: ${JSON.stringify(changed)} is schema-valid but unwrap says ${"error" in read ? read.error : ""}`,
        );
        // The provider schema is shared with an architecture review, which gives no verdict: a null lead member is
        // schema-valid, and the shape check rejects it only for an ordinary run.
        const members = read.result as Record<string, unknown>;
        const lead = ["verdict", "verdictReason", "keyPoints"].some(
          (member) => !(member in members),
        );
        assert.equal(
          resultShapeError(phase, read.result, { architectureReview: lead }),
          undefined,
          `${name}: ${JSON.stringify(changed)} is schema-valid but fails the shape check`,
        );
      }
    }
    // The corpus reaches both sides, so the assertion above is not vacuous.
    assert.ok(schemaValid > 0 && rejected > 0);
  });
}

test("the schemas are an object whose one member holds the per-result branches, never a top-level oneOf, anyOf or allOf", () => {
  for (const phase of Object.keys(EXAMPLES)) {
    const schema = phaseResultSchema(phase)!;
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, [RESULT_ENVELOPE_KEY]);
    for (const keyword of ["oneOf", "anyOf", "allOf", "enum", "not"])
      assert.equal(keyword in schema, false, `${phase} ${keyword}`);
  }
});

test("every schema is accepted by Codex's strict mode: each object lists all its properties as required and forbids others", () => {
  const check = (node: unknown, where: string) => {
    if (!node || typeof node !== "object") return;
    const schema = node as Record<string, unknown>;
    if (schema.type === "object") {
      const properties = Object.keys(
        (schema.properties ?? {}) as Record<string, unknown>,
      );
      assert.deepEqual(
        [...((schema.required ?? []) as string[])].sort(),
        [...properties].sort(),
        where,
      );
      assert.equal(schema.additionalProperties, false, where);
    }
    for (const [key, child] of Object.entries(schema)) {
      if (key === "properties")
        for (const [name, member] of Object.entries(
          child as Record<string, unknown>,
        ))
          check(member, `${where}.${name}`);
      else if (key === "anyOf")
        (child as unknown[]).forEach((branch, index) =>
          check(branch, `${where}[${index}]`),
        );
      else if (key === "items") check(child, `${where}[]`);
    }
  };
  for (const phase of Object.keys(EXAMPLES))
    check(phaseResultSchema(phase), phase);
});

test("an unknown phase has no schema", () => {
  assert.equal(phaseResultSchema("checks"), undefined);
  assert.equal(phaseResultSchema("nonsense"), undefined);
});

test("unwrapping drops the members a provider filled with null, and refuses a report that is not an object", () => {
  assert.deepEqual(
    unwrapReport(wrap({ result: "blocked", blocker: "b", summary: null })),
    { result: { result: "blocked", blocker: "b" } },
  );
  for (const value of [{}, wrap(null), wrap([]), wrap("x"), [], null, "x"])
    assert.match(
      (unwrapReport(value) as { error: string }).error,
      /report/u,
      JSON.stringify(value),
    );
});
