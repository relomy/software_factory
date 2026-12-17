// The review audit: its shape check, the flags raised over it (flag-only), the gaps sent back to the model, and the
// gate counts and comment lines they produce.
import assert from "node:assert/strict";
import test from "node:test";
import {
  auditError,
  auditFlags,
  auditRepairPrompt,
  readAudit,
  type ReviewAudit,
} from "./review-audit.ts";
import { assessReview } from "./review-evidence.ts";
import { reviewFindingsError } from "./review-findings.ts";
import { checkBeforeMergingLines, reviewGateOf } from "./review-gate.ts";

const audit = (over: Partial<ReviewAudit> = {}): ReviewAudit => ({
  commandsRun: [{ command: "npm test", result: "passed", output: "ok" }],
  red: [{ testFile: "a.test.ts", command: "npm test", output: "1 failed" }],
  claims: [{ claim: "adds a", verdict: "verified", evidence: "a.ts:3" }],
  risks: [
    { risk: "null input at a.ts:3", probe: "a.ts:3", outcome: "guarded" },
  ],
  defects: [],
  couldNotRun: [],
  ...over,
});
const COMMANDS = [{ command: "cd x && npm test", exitCode: 0 }];
const evidence = { commands: COMMANDS, diffTestFiles: ["a.test.ts"] };
const kinds = (a: ReviewAudit | undefined, e = evidence) =>
  auditFlags(a, { pullRequestBody: "body", ...e }).map((f) => f.kind);

test("a complete audit raises no flag", () => {
  assert.deepEqual(kinds(audit()), []);
});

test("no audit is one flag", () => {
  assert.deepEqual(kinds(undefined), ["missing"]);
});

test("a command absent from the record is flagged, a recorded one is not", () => {
  const flags = auditFlags(
    audit({
      commandsRun: [
        { command: "npm test", result: "passed", output: "ok" },
        { command: "make nothing", result: "passed", output: "ok" },
      ],
    }),
    evidence,
  );
  assert.deepEqual(
    flags.map((f) => f.kind),
    ["unrecordedCommand"],
  );
  assert.match(flags[0]!.line, /^- Flagged: .*make nothing/);
});

test("an unavailable command record is Not checked, not a flag per command", () => {
  const flags = auditFlags(audit(), { diffTestFiles: ["a.test.ts"] });
  assert.deepEqual(
    flags.map((f) => f.kind),
    ["commandsUnchecked"],
  );
  assert.match(flags[0]!.line, /^- Not checked:/);
});

test("empty risks, empty claims over a body with text, refuted claims and unresolved defects are flagged", () => {
  const flags = auditFlags(
    audit({
      risks: [],
      claims: [
        { claim: "has 5 tests", verdict: "refuted", evidence: "a.ts:1" },
      ],
      defects: [
        { defect: "off by one", status: "unresolved", detail: "n=0 gives 1" },
      ],
    }),
    evidence,
  );
  assert.deepEqual(
    flags.map((f) => f.kind),
    ["emptyTable", "refutedClaim", "unresolvedDefect"],
  );
  assert.match(flags[1]!.line, /has 5 tests/);
  assert.deepEqual(kinds(audit({ claims: [] })), ["emptyTable"]);
  assert.deepEqual(
    auditFlags(audit({ claims: [] }), evidence).map((f) => f.kind),
    [],
  );
});

test("a row without its evidence or probe is flagged, and a risk names a file:line", () => {
  assert.deepEqual(
    kinds(
      audit({
        claims: [{ claim: "c", verdict: "verified", evidence: "" }],
        risks: [{ risk: "r", probe: "", outcome: "o" }],
      }),
    ),
    ["rowWithoutEvidence", "rowWithoutEvidence", "rowWithoutEvidence"],
  );
});

test("each couldNotRun entry is flagged with its command and exact error, and covers the added test files", () => {
  const flags = auditFlags(
    audit({
      red: [],
      couldNotRun: [
        { command: "npm test", error: "EPERM: operation not permitted" },
      ],
    }),
    evidence,
  );
  assert.deepEqual(
    flags.map((f) => f.kind),
    ["couldNotRun"],
  );
  assert.match(flags[0]!.line, /npm test.*EPERM: operation not permitted/);
});

test("an added test file with neither a red row nor a couldNotRun row is flagged", () => {
  assert.deepEqual(kinds(audit({ red: [] })), ["noRedEvidence"]);
});

test("the shape check: a malformed audit is an invalid result with a specific error", () => {
  assert.equal(auditError({ audit: audit() }), undefined);
  assert.equal(auditError({}), undefined);
  assert.match(auditError({ audit: "x" })!, /audit must be an object/);
  assert.match(
    auditError({
      audit: {
        ...audit(),
        claims: [{ claim: "c", verdict: "maybe", evidence: "" }],
      },
    })!,
    /claims\[0\] verdict must be one of verified, refuted, unverifiable/,
  );
  assert.match(
    auditError({ audit: { ...audit(), risks: undefined } })!,
    /risks must be an array/,
  );
  const many = Array.from({ length: 11 }, () => ({
    command: "c",
    result: "passed",
    output: "",
  }));
  assert.match(
    auditError({ audit: { ...audit(), commandsRun: many } })!,
    /commandsRun holds at most 10 rows, got 11/,
  );
  assert.match(
    reviewFindingsError({
      audit: { ...audit(), defects: [{ defect: "d", status: "fixed" }] },
    })!,
    /defects\[0\] detail must be a string/,
  );
});

test("readAudit returns the validated rows", () => {
  assert.deepEqual(readAudit({ audit: audit() }), audit());
  assert.equal(readAudit({}), undefined);
});

test("the repair prompt names exactly what is missing, and is empty when nothing is", () => {
  const reviewed = { result: "reviewed" };
  assert.match(auditRepairPrompt(reviewed, [])!, /`audit` member is missing/);
  assert.match(
    auditRepairPrompt({ ...reviewed, audit: audit({ red: [] }) }, [
      "a.test.ts",
      "b.test.ts",
    ])!,
    /added test file a\.test\.ts; .*added test file b\.test\.ts/,
  );
  assert.equal(
    auditRepairPrompt({ ...reviewed, audit: audit() }, ["a.test.ts"]),
    undefined,
  );
  assert.equal(
    auditRepairPrompt(
      {
        ...reviewed,
        audit: audit({ red: [], couldNotRun: [{ command: "c", error: "e" }] }),
      },
      ["a.test.ts"],
    ),
    undefined,
  );
  assert.equal(auditRepairPrompt({ result: "blocked" }, []), undefined);
  assert.equal(
    auditRepairPrompt({ ...reviewed, audit: audit({ red: [] }) }, undefined),
    undefined,
  );
});

test("assessReview raises the flags; the gate counts each and the comment lists them; nothing holds", () => {
  const assessed = assessReview(
    { findings: [], criteria: [], audit: audit({ risks: [], red: [] }) },
    { ...evidence, pullRequestBody: "body" },
  );
  const gate = reviewGateOf(assessed);
  assert.equal(gate.auditEmptyTables, 1);
  assert.equal(gate.auditNoRedEvidence, 1);
  assert.equal(gate.auditMissing, 0);
  assert.equal(gate.held, false);
  const lines = checkBeforeMergingLines(assessed);
  assert.ok(
    lines.some((line) =>
      /^- Flagged: the audit's risks table is empty/.test(line),
    ),
  );
  const missing = reviewGateOf(
    assessReview({ findings: [], criteria: [] }, evidence),
  );
  assert.equal(missing.auditMissing, 1);
  assert.equal(missing.held, false);
});
