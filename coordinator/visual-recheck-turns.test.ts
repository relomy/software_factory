// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// The retake after a review's fix turn: when it runs, what a still visible problem costs, and every way it can fail.
// Fake sessions and a fake worktree; no model.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import {
  prReviewResult,
  type FixReport,
  type ListedFinding,
} from "./pr-review-result.ts";
import type { VisualRecheck } from "./run-task-types.ts";
import { RETAKE_MINIMUM_MS, recheckFix } from "./visual-recheck-turns.ts";

const FIRST = "a".repeat(40);
const SECOND = "b".repeat(40);

const finding = (title: string): ListedFinding => ({
  axis: "spec",
  title,
  path: "web/src/NflView.tsx",
  line: 4,
  body: `${title} on a phone.`,
  severity: "required",
  confirmed: true,
});
const findings = [finding("Cut off"), finding("Overlaps")];

const reply = (...outcomes: Array<[number, "fixed" | "unresolved"]>) => ({
  stdout: block(
    JSON.stringify({
      result: "fixed",
      outcomes: outcomes.map(([number, status]) => ({
        number,
        status,
        reason: status === "fixed" ? null : "Still cut off.",
        commit: null,
      })),
    }),
  ),
  resume: () => undefined,
});

const firstFix = (commit = FIRST): FixReport => ({
  outcomes: new Map([
    [1, { number: 1, status: "fixed", commit }],
    [2, { number: 2, status: "fixed", commit }],
  ]),
  commits: [commit],
});

async function recheckWith({
  fix = firstFix(),
  owed = [true, true],
  closes = [true, true],
  retakes,
  again = async () => ({
    outcomes: new Map([[1, { number: 1, status: "fixed" as const }]]),
    commits: [SECOND],
  }),
  deadlineAt,
  heads = [FIRST, FIRST, SECOND, SECOND],
  override = {},
  onRetake,
  listed = findings,
}: {
  fix?: FixReport;
  owed?: boolean[];
  closes?: boolean[];
  retakes: Array<ReturnType<typeof reply> | Error>;
  again?: (found: readonly ListedFinding[]) => Promise<FixReport>;
  deadlineAt?: number;
  heads?: string[];
  // Replaces members of the fake `VisualRecheck`, to make one of them fail.
  override?: Partial<VisualRecheck>;
  // Runs when a retake turn is sent.
  onRetake?: () => void;
  listed?: readonly ListedFinding[];
}) {
  const log: string[] = [];
  const prompts: string[] = [];
  const asked: ListedFinding[][] = [];
  const recheck: VisualRecheck = {
    beforeFix: async () => undefined,
    owed: async (isAgain) => {
      log.push(isAgain ? "owed-again" : "owed");
      return owed.shift() ?? false;
    },
    open: async () => {
      log.push("open");
      return { directory: "/shots/retake", names: ["after--nfl--390.png"] };
    },
    close: async () => {
      log.push("close");
      return closes.shift() ?? false;
    },
    unchecked: () => log.push("unchecked"),
    ...override,
  };
  const queue = [...heads];
  const runner = {
    readHead: async () => queue[0]!,
  };
  const report = await recheckFix(runner, {
    fix,
    findings: listed,
    confirmed: listed,
    recheck,
    deadlineAt,
    signal: undefined,
    shape: {},
    recordDiscard: async () => undefined,
    discard: async () => undefined,
    retake: async (prompt) => {
      prompts.push(prompt);
      onRetake?.();
      const next = retakes.shift();
      if (next === undefined) throw new Error("no retake scripted");
      if (next instanceof Error) throw next;
      queue.shift();
      return next;
    },
    fixAgain: async (found, beforeHead) => {
      asked.push([...found]);
      log.push(`fix-from-${beforeHead.slice(0, 1)}`);
      queue.shift();
      return again(found);
    },
  });
  return { report, log, prompts, asked };
}

const dispositionOf = (report: FixReport, number: number) => {
  assert.ok("outcomes" in report);
  return report.outcomes.get(number)?.status;
};

test("a fix that touches no UI path is not retaken", async () => {
  const { report, log } = await recheckWith({ owed: [false], retakes: [] });
  assert.deepEqual(log, ["owed"]);
  assert.deepEqual(report, firstFix());
});

test("a fix with no commit is not retaken", async () => {
  const fix: FixReport = { outcomes: new Map(), commits: [] };
  const { report, log } = await recheckWith({ fix, retakes: [] });
  assert.deepEqual(log, []);
  assert.equal(report, fix);
});

test("a failed fix is not retaken", async () => {
  const fix: FixReport = { failure: "The fix turn failed." };
  const { log } = await recheckWith({ fix, retakes: [] });
  assert.deepEqual(log, []);
});

test("a retake that shows every problem gone changes nothing and asks for no second fix", async () => {
  const { report, log, prompts } = await recheckWith({
    retakes: [reply([1, "fixed"], [2, "fixed"])],
  });
  assert.deepEqual(log, ["owed", "open", "close"]);
  assert.match(prompts[0]!, /after--nfl--390\.png/u);
  assert.match(prompts[0]!, /\/shots\/retake/u);
  assert.deepEqual(report, firstFix());
});

test("a problem still visible gets one more fix and one more retake, and is fixed when the second retake shows it gone", async () => {
  const { report, log, asked } = await recheckWith({
    retakes: [reply([1, "fixed"], [2, "unresolved"]), reply([2, "fixed"])],
  });
  assert.deepEqual(log, [
    "owed",
    "open",
    "close",
    "fix-from-a",
    "owed-again",
    "open",
    "close",
  ]);
  assert.deepEqual(
    asked[0]!.map(({ title }) => title),
    ["Overlaps"],
  );
  assert.equal(dispositionOf(report, 1), "fixed");
  assert.equal(dispositionOf(report, 2), "fixed");
  assert.ok("commits" in report);
  assert.deepEqual(report.commits, [FIRST, SECOND]);
});

test("a problem still visible after the second retake is unresolved, and there is no third attempt", async () => {
  const { report, log } = await recheckWith({
    retakes: [reply([1, "fixed"], [2, "unresolved"]), reply([2, "unresolved"])],
  });
  assert.equal(log.filter((entry) => entry.startsWith("fix-")).length, 1);
  assert.equal(log.filter((entry) => entry === "open").length, 2);
  assert.equal(dispositionOf(report, 1), "fixed");
  assert.equal(dispositionOf(report, 2), "unresolved");
  assert.ok("outcomes" in report);
  assert.match(report.outcomes.get(2)!.reason!, /second retake/u);
});

test("a second fix that fails leaves the finding unresolved with its reason and takes no second retake", async () => {
  const { report, log } = await recheckWith({
    retakes: [reply([1, "fixed"], [2, "unresolved"])],
    again: async () => ({
      failure: "The fix turn failed. Its changes were discarded.",
    }),
  });
  assert.equal(log.filter((entry) => entry === "open").length, 1);
  assert.equal(dispositionOf(report, 2), "unresolved");
  assert.ok("outcomes" in report);
  assert.match(report.outcomes.get(2)!.reason!, /The fix turn failed/u);
});

test("a second fix whose commits the checks discarded leaves the finding unresolved", async () => {
  const { report } = await recheckWith({
    retakes: [reply([1, "fixed"], [2, "unresolved"])],
    owed: [true],
    again: async () => ({
      outcomes: new Map([[1, { number: 1, status: "fixed" as const }]]),
      commits: [],
      discarded: "The fix commits failed the configured checks.",
    }),
  });
  assert.equal(dispositionOf(report, 2), "unresolved");
  assert.ok("outcomes" in report);
  assert.match(report.outcomes.get(2)!.reason!, /configured checks/u);
  assert.equal(dispositionOf(report, 1), "fixed");
});

test("a retake that fails leaves the fix standing and says it was not checked", async () => {
  const { report, log } = await recheckWith({ retakes: [new Error("crash")] });
  assert.deepEqual(log, ["owed", "open", "unchecked"]);
  assert.deepEqual(report, firstFix());
});

test("a retake with an unusable reply leaves the fix standing and says it was not checked", async () => {
  const { log } = await recheckWith({
    retakes: [{ stdout: "no result", resume: () => undefined }],
  });
  assert.deepEqual(log, ["owed", "open", "unchecked"]);
});

test("a retake that does not answer for every fixed finding is not used", async () => {
  const { report, log } = await recheckWith({
    retakes: [reply([1, "fixed"])],
  });
  assert.deepEqual(log, ["owed", "open", "unchecked"]);
  assert.deepEqual(report, firstFix());
});

test("a partial retake is not a verdict, even when it says a problem is still visible", async () => {
  const { report, log } = await recheckWith({
    closes: [false],
    retakes: [reply([1, "fixed"], [2, "unresolved"])],
  });
  assert.deepEqual(log, ["owed", "open", "close", "unchecked"]);
  assert.deepEqual(report, firstFix());
});

test("with too little time before the deadline the retake is not started", async () => {
  const { report, log } = await recheckWith({
    deadlineAt: Date.now() + 5 * 60_000,
    retakes: [],
  });
  assert.deepEqual(log, ["owed", "unchecked"]);
  assert.deepEqual(report, firstFix());
});

test("a second retake that cannot finish leaves the second fix standing and says it was not checked", async () => {
  const { report, log } = await recheckWith({
    retakes: [reply([1, "fixed"], [2, "unresolved"]), new Error("crash")],
  });
  assert.equal(log.at(-1), "unchecked");
  assert.equal(dispositionOf(report, 2), "fixed");
});

test("no second retake is taken when the second fix left the head where it was", async () => {
  const { log } = await recheckWith({
    owed: [true, false],
    retakes: [reply([1, "fixed"], [2, "unresolved"])],
  });
  assert.equal(log.filter((entry) => entry === "open").length, 1);
  assert.ok(!log.includes("unchecked"));
});

test("a retake that changed the repository is discarded and not used", async () => {
  const log: string[] = [];
  const report = await recheckFix(
    { readHead: async () => FIRST },
    {
      fix: firstFix(),
      findings,
      confirmed: findings,
      recheck: {
        beforeFix: async () => undefined,
        owed: async () => true,
        open: async () => ({ directory: "/s", names: ["after--a.png"] }),
        close: async () => {
          log.push("close");
          return true;
        },
        unchecked: () => log.push("unchecked"),
      },
      deadlineAt: undefined,
      signal: undefined,
      shape: {},
      recordDiscard: async () => undefined,
      discard: async () => ({ commits: [SECOND], files: [] }),
      retake: async () => reply([1, "unresolved"], [2, "unresolved"]),
      fixAgain: async () => {
        throw new Error("no second fix");
      },
    },
  );
  assert.deepEqual(log, ["unchecked"]);
  assert.deepEqual(report, firstFix());
});

test("the second retake lists the finding still visible under its own number, not the first finding", async () => {
  const { report, prompts } = await recheckWith({
    retakes: [reply([1, "fixed"], [2, "unresolved"]), reply([2, "unresolved"])],
  });
  assert.match(prompts[1]!, /^2\. .*Overlaps/mu);
  assert.doesNotMatch(prompts[1]!, /Cut off/u);
  assert.equal(dispositionOf(report, 1), "fixed");
  assert.equal(dispositionOf(report, 2), "unresolved");
});

test("a second retake that shows the finding still visible gone settles that finding, whichever number it has", async () => {
  const { report, log } = await recheckWith({
    retakes: [reply([1, "fixed"], [2, "unresolved"]), reply([2, "fixed"])],
  });
  assert.ok(!log.includes("unchecked"));
  assert.equal(dispositionOf(report, 1), "fixed");
  assert.equal(dispositionOf(report, 2), "fixed");
});

test("a retake whose directory cannot be opened leaves the fix unchecked and the review going", async () => {
  const { report, log } = await recheckWith({
    retakes: [],
    override: {
      open: async () => {
        throw new Error("no space left");
      },
    },
  });
  assert.deepEqual(log, ["owed", "unchecked"]);
  assert.deepEqual(report, firstFix());
});

test("a failure in deciding whether a retake is owed leaves the fix unchecked and the review going", async () => {
  const { report, log } = await recheckWith({
    retakes: [],
    override: {
      owed: async () => {
        throw new Error("git failed");
      },
    },
  });
  assert.deepEqual(log, ["unchecked"]);
  assert.deepEqual(report, firstFix());
});

test("a failure in closing the retake leaves the fix unchecked", async () => {
  const { report, log } = await recheckWith({
    retakes: [reply([1, "fixed"], [2, "fixed"])],
    override: {
      close: async () => {
        throw new Error("unreadable");
      },
    },
  });
  assert.deepEqual(log, ["owed", "open", "unchecked"]);
  assert.deepEqual(report, firstFix());
});

test("with too little time left, a problem still visible gets no second fix and is unresolved", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    const { report, log, asked } = await recheckWith({
      deadlineAt: 1_000_000 + RETAKE_MINIMUM_MS + 1_000,
      retakes: [reply([1, "fixed"], [2, "unresolved"])],
      // The first retake uses up the time that was left.
      onRetake: () => mock.timers.tick(2_000),
    });
    assert.equal(asked.length, 0);
    assert.equal(log.filter((entry) => entry.startsWith("fix-")).length, 0);
    assert.equal(dispositionOf(report, 1), "fixed");
    assert.equal(dispositionOf(report, 2), "unresolved");
    assert.ok("outcomes" in report);
    assert.match(report.outcomes.get(2)!.reason!, /time/u);
  } finally {
    mock.timers.reset();
  }
});

const DROPPED = "d".repeat(40);

// What the review reports for each finding after the fix and the retakes.
const dispositionsAfter = (report: FixReport) =>
  prReviewResult({ prose: "", findings, fix: report }).findings.map((item) => ({
    disposition: item.disposition,
    commit: "commit" in item ? item.commit : undefined,
    reason: "reason" in item ? item.reason : undefined,
  }));

test("a finding fixed with no commit stays unresolved after a second fix when the first fix dropped commits", async () => {
  const fix: FixReport = {
    outcomes: new Map([
      [1, { number: 1, status: "fixed" }],
      [2, { number: 2, status: "fixed", commit: FIRST }],
    ]),
    commits: [FIRST],
    dropped: [DROPPED],
  };
  const { report } = await recheckWith({
    fix,
    retakes: [reply([1, "fixed"], [2, "unresolved"]), reply([2, "fixed"])],
    again: async () => ({
      outcomes: new Map([
        [1, { number: 1, status: "fixed" as const, commit: SECOND }],
      ]),
      commits: [SECOND],
    }),
  });
  assert.deepEqual(dispositionsAfter(report), [
    {
      disposition: "unresolved",
      commit: undefined,
      reason: "Its fix commit was dropped.",
    },
    { disposition: "fixed", commit: SECOND, reason: undefined },
  ]);
});

test("a finding the second fix fixed with no commit gets the second fix's commit even when the first fix dropped commits", async () => {
  const fix: FixReport = {
    outcomes: new Map([
      [1, { number: 1, status: "fixed", commit: FIRST }],
      [2, { number: 2, status: "fixed", commit: FIRST }],
    ]),
    commits: [FIRST],
    dropped: [DROPPED],
  };
  const { report } = await recheckWith({
    fix,
    retakes: [reply([1, "fixed"], [2, "unresolved"]), reply([2, "fixed"])],
  });
  assert.deepEqual(dispositionsAfter(report), [
    { disposition: "fixed", commit: FIRST, reason: undefined },
    { disposition: "fixed", commit: SECOND, reason: undefined },
  ]);
});

test("a finding the second fix fixed with no commit stays unresolved when the second fix dropped commits", async () => {
  const { report } = await recheckWith({
    retakes: [reply([1, "fixed"], [2, "unresolved"]), reply([2, "fixed"])],
    again: async () => ({
      outcomes: new Map([[1, { number: 1, status: "fixed" as const }]]),
      commits: [SECOND],
      dropped: [DROPPED],
    }),
  });
  assert.equal(dispositionsAfter(report)[1]!.disposition, "unresolved");
});

test("without dropped commits a finding fixed with no commit gets the first fix's last commit", async () => {
  const fix: FixReport = {
    outcomes: new Map([
      [1, { number: 1, status: "fixed" }],
      [2, { number: 2, status: "fixed" }],
    ]),
    commits: [FIRST],
  };
  const { report } = await recheckWith({
    fix,
    retakes: [reply([1, "fixed"], [2, "unresolved"]), reply([2, "fixed"])],
  });
  assert.equal(dispositionsAfter(report)[0]!.commit, FIRST);
});

const description = (prSummary: string) => ({
  prSummary,
  prEvidence: "E",
  prMergeDanger: "D",
});
// Finding 1 is about the description alone; finding 2 is a code problem, still visible after the first fix.
const withDescriptionFinding = [
  { ...finding("Wrong claim"), severity: "optional" as const },
  finding("Overlaps"),
];
type FixExtras = Partial<Extract<FixReport, { commits: readonly string[] }>>;
const descriptionFirst = (extra: FixExtras): FixReport => ({
  outcomes: new Map([
    [1, { number: 1, status: "fixed" }],
    [2, { number: 2, status: "fixed", commit: FIRST }],
  ]),
  commits: [FIRST],
  ...extra,
});
const afterSecondFix = async (first: FixExtras, second: FixExtras) => {
  const { report } = await recheckWith({
    fix: descriptionFirst(first),
    listed: withDescriptionFinding,
    retakes: [reply([1, "fixed"], [2, "unresolved"]), reply([2, "fixed"])],
    again: async () => ({
      outcomes: new Map([[1, { number: 1, status: "fixed" as const }]]),
      commits: [SECOND],
      ...second,
    }),
  });
  return prReviewResult({
    prose: "",
    findings: withDescriptionFinding,
    fix: report,
  });
};

for (const [name, second] of [
  ["gives no description", {}],
  [
    "drops commits",
    { dropped: [DROPPED], droppedReason: "Its fix commit was dropped." },
  ],
  ["gives an unusable description", { descriptionFailure: "Unusable." }],
] as const)
  test(`a finding the first fix's description fixed names no commit, and keeps that description, when a second fix ${name}`, async () => {
    const result = await afterSecondFix(
      { description: description("First.") },
      second,
    );
    const [described] = result.findings;
    assert.equal(described?.disposition, "fixed");
    assert.equal(described?.commit, undefined);
    assert.ok("prSummary" in result);
    assert.equal(result.prSummary, "First.");
  });

test("a finding whose description could not be used stays unresolved after a second fix that gives one", async () => {
  const result = await afterSecondFix(
    { descriptionFailure: "Unusable." },
    { description: description("Second.") },
  );
  const [described, code] = result.findings;
  assert.equal(described?.disposition, "unresolved");
  assert.equal(described?.reason, "Unusable.");
  assert.equal(code?.commit, SECOND);
});
