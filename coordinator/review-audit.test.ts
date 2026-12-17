// The review audit: its shape check, the flags raised over it (flag-only), the gaps sent back to the model, and the
// gate counts and comment lines they produce.
import assert from "node:assert/strict";
import test from "node:test";
import {
  auditError,
  auditFlags,
  auditGaps,
  auditRepairPrompt,
  readAudit,
  type ReviewAudit,
} from "./review-audit.ts";
import { assessReview } from "./review-evidence.ts";
import { reviewFindingsError } from "./review-findings.ts";
import { checkBeforeMergingLines, reviewGateOf } from "./review-gate.ts";

const RED_COMMAND = "node --test a.test.ts";
const audit = (over: Partial<ReviewAudit> = {}): ReviewAudit => ({
  commandsRun: [{ command: "npm test", result: "passed", output: "ok" }],
  red: [{ testFile: "a.test.ts", command: RED_COMMAND, output: "1 failed" }],
  claims: [{ claim: "adds a", verdict: "verified", evidence: "a.ts:3" }],
  risks: [
    { risk: "null input at a.ts:3", probe: "npm test", outcome: "guarded" },
  ],
  defects: [],
  couldNotRun: [],
  ...over,
});
// A risk whose probe is the red command itself, for tests whose command record holds only that command.
const PROBED_RISK = {
  risk: "null input at a.ts:3",
  probe: RED_COMMAND,
  outcome: "guarded",
};
const COMMANDS = [
  { command: "cd x && npm test", exitCode: 0 },
  { command: `cd x && ${RED_COMMAND}`, exitCode: 1 },
];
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

test("a claimed command matches the normalized recorded command, not any claim containing a short recorded one", () => {
  const flagged = (command: string, recorded: string, extra = {}) =>
    auditFlags(
      audit({
        commandsRun: [{ command, result: "passed", output: "ok" }],
        red: [],
      }),
      {
        diffTestFiles: [],
        commands: [{ command: recorded, exitCode: 0, ...extra }],
      },
    ).filter((f) => f.kind === "unrecordedCommand").length;
  assert.equal(flagged("git log --oneline -5", "git"), 1);
  assert.equal(flagged("rm -rf x && cd y", "cd"), 1);
  assert.equal(flagged("npm test", "cd /repo &&   npm  test"), 0);
  assert.equal(flagged("npm test", "cd a && cd b && npm test"), 0);
  assert.equal(flagged("npm test", "npm test -- a.test.ts"), 0);
  assert.equal(flagged("npm te", "npm test"), 1);
  assert.equal(
    flagged("npm test -- a.test.ts", "npm test", { commandTruncated: true }),
    0,
  );
});

const COMPOUND =
  "cat x | head -170; node scripts/run-unit-tests.mjs a.test.ts b.test.ts 2>&1 | tail -20";

test("a claimed command equal to a whole segment of a recorded compound line is in the record; part of a segment is not", () => {
  const unrecorded = (command: string, recorded = COMPOUND) =>
    auditFlags(
      audit({
        commandsRun: [{ command, result: "passed", output: "ok" }],
        red: [],
      }),
      {
        diffTestFiles: [],
        commands: [{ command: recorded, exitCode: 0 }],
      },
    ).filter((f) => f.kind === "unrecordedCommand").length;
  assert.equal(
    unrecorded("node scripts/run-unit-tests.mjs a.test.ts b.test.ts"),
    0,
  );
  assert.equal(unrecorded("cat x"), 0);
  assert.equal(unrecorded("head -170"), 0);
  assert.equal(unrecorded("node scripts/run-unit-tests.mjs a.test.ts"), 1);
  assert.equal(unrecorded("run-unit-tests.mjs a.test.ts b.test.ts"), 1);
});

test("only the last segment's own exit code speaks for a red claim: a nonzero exit of `A && true && false` says nothing of A", () => {
  const flags = (claim: string, recorded: string) =>
    auditFlags(
      audit({
        commandsRun: [],
        risks: [PROBED_RISK],
        red: [{ testFile: "a.test.ts", command: claim, output: "f" }],
      }),
      {
        diffTestFiles: ["a.test.ts"],
        commands: [{ command: recorded, exitCode: 1 }],
      },
    ).map((f) => f.kind);
  assert.deepEqual(
    flags("node --test a.test.ts", "node --test a.test.ts && true && false"),
    ["noRedEvidence"],
  );
  assert.deepEqual(flags("false", "node --test a.test.ts && true && false"), [
    "noRedEvidence",
  ]);
});

test("separators inside quotes do not split a recorded line, and a claim with unbalanced quotes is unrecorded", () => {
  const unrecorded = (claim: string, recorded: string) =>
    auditFlags(
      audit({
        commandsRun: [{ command: claim, result: "passed", output: "ok" }],
        red: [],
      }),
      { diffTestFiles: [], commands: [{ command: recorded, exitCode: 0 }] },
    ).filter((f) => f.kind === "unrecordedCommand").length;
  assert.equal(unrecorded('b"', 'node -e "a; b"'), 1);
  assert.equal(unrecorded("y'", "bash -c 'x | y'"), 1);
  assert.equal(unrecorded("y", "bash -c 'x | y'"), 1);
  assert.equal(unrecorded('node -e "a', 'node -e "a; b"'), 1);
  assert.equal(unrecorded('node -e "a; b"', 'node -e "a; b"'), 0);
  assert.equal(unrecorded("bash -c 'x | y'", "cd z && bash -c 'x | y'"), 0);
});

test("a red row claimed from a segment counts the line's exit code only when a pipe or semicolon does not mask it", () => {
  const redFlags = (recorded: string, exitCode: number) =>
    auditFlags(
      audit({
        commandsRun: [],
        risks: [PROBED_RISK],
        red: [
          {
            testFile: "a.test.ts",
            command: "node --test a.test.ts",
            output: "f",
          },
        ],
      }),
      {
        diffTestFiles: ["a.test.ts"],
        commands: [{ command: recorded, exitCode }],
      },
    ).map((f) => f.kind);
  // A pipe's exit is the last command's, so `| tail` can hide a failure.
  assert.deepEqual(redFlags("node --test a.test.ts 2>&1 | tail -5", 1), [
    "noRedEvidence",
  ]);
  assert.deepEqual(redFlags("node --test a.test.ts; echo done", 1), [
    "noRedEvidence",
  ]);
  assert.deepEqual(redFlags("ls | node --test a.test.ts 2>&1", 1), []);
  assert.deepEqual(redFlags("node --test a.test.ts && echo ok", 1), [
    "noRedEvidence",
  ]);
  assert.deepEqual(redFlags("node --test a.test.ts && npm run lint", 1), [
    "noRedEvidence",
  ]);
  assert.deepEqual(redFlags("node --test a.test.ts", 1), []);
});

test("a couldNotRun row clears a test file only when its command is a recorded failed run", () => {
  const gaps = (
    row: { command: string; error: string },
    commands: { command: string; exitCode: number }[],
  ) =>
    auditGaps(audit({ red: [], couldNotRun: [row] }), ["a.test.ts"], commands)
      .length;
  const ran = [{ command: "npm test", exitCode: 0 }];
  // The real shapes: a description of a plan, and a command that was never tried or that passed.
  assert.equal(
    gaps(
      {
        command: "red run for a.test.ts",
        error: "The diff only adds arguments",
      },
      ran,
    ),
    1,
  );
  assert.equal(
    gaps(
      {
        command: "npm test",
        error: "Not run; only the focused tests a.test.ts were run.",
      },
      ran,
    ),
    1,
  );
  assert.equal(
    gaps({ command: "node --test a.test.ts", error: "EPERM" }, [
      { command: "cd x && node --test a.test.ts", exitCode: 1 },
    ]),
    0,
  );
  const flags = auditFlags(
    audit({
      red: [],
      couldNotRun: [{ command: "red run for a.test.ts", error: "plan" }],
    }),
    { commands: ran, diffTestFiles: ["a.test.ts"] },
  );
  assert.deepEqual(
    flags.map((f) => f.kind),
    ["couldNotRun", "noRedEvidence"],
  );
  assert.match(flags[0]!.line, /no failed run/);
});

test("a red row naming a recorded command that passed is flagged; one that failed is not", () => {
  const row = (command: string) =>
    audit({
      commandsRun: [],
      risks: [PROBED_RISK],
      red: [{ testFile: "a.test.ts", command, output: "1 failed" }],
    });
  const commands = [
    { command: "node --test a.test.ts", exitCode: 0 },
    { command: "node --test a.test.ts --bail", exitCode: 2 },
  ];
  const kindsOf = (command: string) =>
    auditFlags(row(command), { commands, diffTestFiles: ["a.test.ts"] }).map(
      (f) => f.kind,
    );
  assert.deepEqual(kindsOf("node --test a.test.ts"), ["noRedEvidence"]);
  assert.deepEqual(kindsOf("node --test a.test.ts --bail"), []);
  const flag = auditFlags(row("node --test a.test.ts"), {
    commands,
    diffTestFiles: ["a.test.ts"],
  })[0]!;
  assert.match(flag.line, /red row.*a\.test\.ts.*did not fail/);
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
        { command: RED_COMMAND, error: "EPERM: operation not permitted" },
      ],
    }),
    evidence,
  );
  assert.deepEqual(
    flags.map((f) => f.kind),
    ["couldNotRun"],
  );
  assert.match(
    flags[0]!.line,
    /node --test a\.test\.ts.*EPERM: operation not permitted/,
  );
});

test("a couldNotRun row covers only the added test files its command or error names", () => {
  const files = ["a.test.ts", "src/b.test.ts"];
  const gaps = (couldNotRun: ReviewAudit["couldNotRun"]) =>
    auditGaps(audit({ red: [], couldNotRun }), files);
  assert.equal(gaps([{ command: "make lint", error: "EPERM" }]).length, 2);
  const one = gaps([
    { command: "make lint", error: "EPERM" },
    { command: "node --test src/b.test.ts", error: "EPERM" },
  ]);
  assert.equal(one.length, 1);
  assert.match(one[0]!, /a\.test\.ts/);
  assert.equal(
    gaps([{ command: "npm test", error: "cannot open b.test.ts" }]).length,
    1,
  );
});

test("a red row covers a test file only when its command names that file", () => {
  const gaps = (command: string) =>
    auditGaps(
      audit({ red: [{ testFile: "src/b.test.ts", command, output: "x" }] }),
      ["src/b.test.ts"],
    );
  assert.equal(gaps("npm test").length, 1);
  assert.equal(gaps("node --test src/b.test.ts").length, 0);
  assert.equal(gaps("node --test b.test.ts").length, 0);
});

test("a command names an added test file by its path or a whole basename token, not a substring, and a shared basename needs the path", () => {
  const covered = (files: string[], command: string) =>
    auditGaps(
      audit({
        red: files.map((testFile) => ({
          testFile,
          command,
          output: "1 failed",
        })),
      }),
      files,
    ).length;
  assert.equal(covered(["a.test.ts"], "node --test data.test.ts"), 1);
  assert.equal(covered(["a.test.ts"], "node --test a.test.ts"), 0);
  assert.equal(covered(["src/a.test.ts"], "node --test src/a.test.ts"), 0);
  assert.equal(covered(["src/a.test.ts"], 'node --test "a.test.ts"'), 0);
  // Two added files share a basename: the bare basename names neither, the full path names its own.
  const both = ["x/a.test.ts", "y/a.test.ts"];
  assert.equal(covered(both, "node --test a.test.ts"), 2);
  assert.equal(
    auditGaps(
      audit({
        red: [
          {
            testFile: "x/a.test.ts",
            command: "node --test x/a.test.ts",
            output: "f",
          },
        ],
        couldNotRun: [],
      }),
      both,
    ).length,
    1,
  );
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
        audit: audit({
          red: [],
          couldNotRun: [{ command: RED_COMMAND, error: "e" }],
        }),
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

test("a risk is settled by a recorded command; a file:line read or an unrecorded command is flagged", () => {
  const withProbe = (probe: string) =>
    kinds(
      audit({
        risks: [{ risk: "null input at a.ts:3", probe, outcome: "guarded" }],
      }),
    );
  assert.deepEqual(withProbe("npm test"), []);
  assert.deepEqual(withProbe("a.ts:3"), ["rowWithoutEvidence"]);
  assert.deepEqual(withProbe("Read the PR body and a.ts:3"), [
    "rowWithoutEvidence",
  ]);
  assert.deepEqual(withProbe("node scripts/never-ran.mjs"), [
    "rowWithoutEvidence",
  ]);
  const flag = auditFlags(
    audit({
      risks: [{ risk: "null input at a.ts:3", probe: "a.ts:3", outcome: "x" }],
    }),
    evidence,
  ).find((item) => item.kind === "rowWithoutEvidence")!;
  assert.match(flag.line, /not a recorded command.*couldNotRun/);
});

test("a pull request body line marked unverified needs a recorded probe or a couldNotRun row with a barrier", () => {
  const body =
    "- Edit diff field: assumed to hold the raw patch\n- Lint passes";
  const flagsOf = (over: Partial<ReviewAudit>) =>
    auditFlags(audit(over), { ...evidence, pullRequestBody: body }).map(
      (f) => f.kind,
    );
  assert.deepEqual(flagsOf({}), ["rowWithoutEvidence"]);
  assert.deepEqual(
    flagsOf({
      risks: [
        {
          risk: "edit diff field holds the raw patch (a.ts:3)",
          probe: "npm test",
          outcome: "held",
        },
      ],
    }),
    [],
  );
  assert.deepEqual(
    flagsOf({
      couldNotRun: [
        {
          command: "curl the edit diff field",
          error: "no network: cannot read what the diff field holds",
        },
      ],
    }),
    ["couldNotRun"],
  );
  assert.deepEqual(
    flagsOf({
      couldNotRun: [{ command: "curl the edit diff field", error: "  " }],
    }).includes("rowWithoutEvidence"),
    true,
  );
});

test("auditGaps asks no row for a moved test file, and the repair prompt does not either", () => {
  const files = ["a.test.ts", "b.test.ts", "c.test.ts"];
  const moved = ["a.test.ts", "b.test.ts"];
  const none = audit({ red: [], couldNotRun: [] });
  assert.equal(auditGaps(none, files, undefined, moved).length, 1);
  assert.match(auditGaps(none, files, undefined, moved)[0]!, /c\.test\.ts/);
  assert.deepEqual(auditGaps(none, moved, undefined, moved), []);
  const flags = auditFlags(none, {
    ...evidence,
    diffTestFiles: files,
    movedTestFiles: moved,
  }).filter((item) => item.kind === "noRedEvidence");
  assert.equal(flags.length, 1);
  assert.equal(
    auditRepairPrompt({ result: "reviewed", audit: none }, moved, moved),
    undefined,
  );
});

test("a body line with no word of four letters is settled by a couldNotRun row with a barrier", () => {
  const body = "Unverified: the UI.";
  const flagsOf = (over: Partial<ReviewAudit>) =>
    auditFlags(audit(over), { ...evidence, pullRequestBody: body }).map(
      (f) => f.kind,
    );
  assert.deepEqual(flagsOf({}), ["rowWithoutEvidence"]);
  assert.deepEqual(
    flagsOf({
      couldNotRun: [
        { command: "open the UI", error: "no browser in the sandbox" },
      ],
    }),
    ["couldNotRun"],
  );
});

test("an empty risks table is not flagged when the doubts are couldNotRun rows with barriers", () => {
  const flagsOf = (over: Partial<ReviewAudit>) =>
    auditFlags(audit({ risks: [], ...over }), {
      ...evidence,
      pullRequestBody: "body",
    }).map((f) => f.kind);
  assert.deepEqual(flagsOf({}), ["emptyTable"]);
  assert.deepEqual(
    flagsOf({
      couldNotRun: [{ command: "curl the api", error: "no network" }],
    }),
    ["couldNotRun"],
  );
});
