import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { issueActivity } from "../coordinator/source-association-request.ts";
import type { CliOptions } from "../coordinator/cli-options.ts";
import {
  finish,
  main,
  plan,
  pullRequestRef,
  readLedger,
  repoName,
  start,
} from "./auto-review.ts";

const repo = "owner/served-repo";
const t0 = new Date("2026-01-01T00:00:00Z");

// Run records as software_factory's `composeRunRecord` writes them: copied from
// the expected value of "a run that publishes a pull request records every
// field" in coordinator/run-record.test.ts at software_factory commit 56bf2b3
// (schema 2, coordinator/run-record.ts). `pullRequest` is the published pull
// request's number or null; the record has no "created" flag.
const implementRecord = {
  schema: 2,
  operation: "implement",
  target: { repository: "relomy/software-factory", number: 859 },
  runId: "11111111-2222-4333-8444-555555555555",
  taskId: "github-relomy-software-factory-issue-859",
  runNumber: 1,
  status: "human-review",
  explore: null,
  stopCategory: "completed",
  review: "not-reviewed",
  pullRequest: 1060,
  phases: [{ name: "implementation", attempt: 1, seconds: 150 }],
  startingRevision: "a".repeat(40),
  modelRequested: { provider: "claude", model: "claude-sonnet-5-5" },
  modelResolved: "claude-sonnet-5-5",
  cost: {
    run: "not-reported",
    phases: [{ name: "implementation", attempt: 1, tokens: "not-reported" }],
  },
  automaticRetries: [],
  workspace: null,
};
// The same test's `review` gate (a Review run's record carries the gate's counts).
const reviewRecord = {
  ...implementRecord,
  operation: "review",
  review: {
    findings: 4,
    fixed: 2,
    requiredUnresolved: 1,
    optionalDeclined: 2,
    inferredDeferred: 3,
    downgradedTested: 0,
    unnamedBarriers: 0,
    allInferred: false,
    testFileCheck: "unlisted",
    held: true,
  },
};
const opened = JSON.stringify(implementRecord);
const ref = { repo, number: 1060 };

function ledgerPath(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "auto-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "nested", "reviews.jsonl");
}

test("a factory pull request is planned and written only when the review starts", (t) => {
  const ledger = ledgerPath(t);
  assert.deepEqual(plan({ repo, record: opened, ledger }), ref);
  assert.deepEqual(readLedger(ledger), []);
  start({ ref, ledger, now: t0 });
  assert.deepEqual(readLedger(ledger), [
    { repo, pr: 1060, event: "started", startedAt: t0.toISOString() },
  ]);
});

test("a pull request already in the ledger, finished or not, is never planned again", (t) => {
  const ledger = ledgerPath(t);
  start({ ref, ledger, now: t0 });
  assert.equal(plan({ repo, record: opened, ledger }), undefined);
  finish({ ref, ledger, now: t0, outcome: "failure", record: "", warn() {} });
  assert.equal(plan({ repo, record: opened, ledger }), undefined);
});

test("an Implement run that published no pull request plans no review", (t) => {
  const ledger = ledgerPath(t);
  const none = JSON.stringify({ ...implementRecord, pullRequest: null });
  assert.equal(plan({ repo, record: none, ledger }), undefined);
});

test("an Implement run that needs the owner plans no review and writes no ledger row, and a later finished run is planned", (t) => {
  const ledger = ledgerPath(t);
  const held = JSON.stringify({
    ...implementRecord,
    status: "needs-human",
    stopCategory: "human-question",
  });
  assert.equal(plan({ repo, record: held, ledger }), undefined);
  assert.deepEqual(readLedger(ledger), []);
  assert.deepEqual(plan({ repo, record: opened, ledger }), ref);
});

test("the plan verb writes an empty pr= for a run that needs the owner and says so", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "auto-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  const logs: string[] = [];
  const log = console.log;
  console.log = (line: string) => logs.push(line);
  try {
    main(["plan"], {
      TARGET_REPO: repo,
      IMPLEMENT_RECORD: JSON.stringify({
        ...implementRecord,
        status: "needs-human",
      }),
      GITHUB_OUTPUT: output,
      AUTO_REVIEW_LEDGER: join(dir, "reviews.jsonl"),
    });
  } finally {
    console.log = log;
  }
  assert.equal(readFileSync(output, "utf8"), "pr=\n");
  assert.match(logs.join("\n"), /needs the owner/u);
  assert.deepEqual(readLedger(join(dir, "reviews.jsonl")), []);
});

test("another repository's pull request with the same number is planned", (t) => {
  const ledger = ledgerPath(t);
  start({ ref, ledger, now: t0 });
  assert.deepEqual(plan({ repo: "owner/other", record: opened, ledger }), {
    repo: "owner/other",
    number: 1060,
  });
});

test("a record that is not a schema 2 Implement record fails loudly", (t) => {
  const ledger = ledgerPath(t);
  for (const record of [
    "not json",
    "{}",
    JSON.stringify({ ...implementRecord, schema: 1 }),
    JSON.stringify({ ...implementRecord, operation: "review" }),
    JSON.stringify({ ...implementRecord, pullRequest: { number: 7 } }),
    JSON.stringify({ ...implementRecord, pullRequest: 0 }),
    JSON.stringify({ ...implementRecord, pullRequest: undefined }),
  ])
    assert.throws(() => plan({ repo, record, ledger }), /record/, record);
});

test("an empty Implement record warns and plans nothing", (t) => {
  const ledger = ledgerPath(t);
  const warnings: string[] = [];
  for (const record of ["", "  \n"])
    assert.equal(
      plan({ repo, record, ledger, warn: (m) => warnings.push(m) }),
      undefined,
    );
  assert.equal(warnings.length, 2);
});

test("a record step after a failed start warns and writes nothing", (t) => {
  const ledger = ledgerPath(t);
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    main(["record"], {
      AUTO_REVIEW_LEDGER: ledger,
      TARGET_REPO: repo,
      REVIEW_PR: "5",
      REVIEW_OUTCOME: "failure",
    });
  } finally {
    console.log = log;
  }
  assert.match(lines.join("\n"), /::warning::.*no started row/);
  assert.deepEqual(readLedger(ledger), []);
});

test("repoName accepts owner/repo only", () => {
  assert.equal(repoName(repo), repo);
  assert.throws(() => repoName(""), /owner\/repo/);
});

test("a finished review records duration, outcome and the review gate's counts", (t) => {
  const ledger = ledgerPath(t);
  start({ ref, ledger, now: t0 });
  const row = finish({
    ref,
    ledger,
    now: new Date(t0.getTime() + 90_000),
    outcome: "success",
    record: JSON.stringify(reviewRecord),
  });
  assert.deepEqual(row, {
    repo,
    pr: 1060,
    event: "finished",
    startedAt: t0.toISOString(),
    endedAt: "2026-01-01T00:01:30.000Z",
    durationMs: 90_000,
    outcome: "success",
    requiredUnresolved: 1,
    optionalDeclined: 2,
    inferredDeferred: 3,
    held: true,
    findings: 4,
    fixed: 2,
  });
  assert.equal(readFileSync(ledger, "utf8").trim().split("\n").length, 2);
});

test("a gate saved before findings and fixed were kept records them as null, with a warning", (t) => {
  const ledger = ledgerPath(t);
  start({ ref, ledger, now: t0 });
  const warnings: string[] = [];
  const { findings: _findings, fixed: _fixed, ...old } = reviewRecord.review;
  const row = finish({
    ref,
    ledger,
    now: t0,
    outcome: "success",
    record: `run-record=${JSON.stringify({ ...reviewRecord, review: old })}`,
    warn: (message) => warnings.push(message),
  });
  assert.equal(row.requiredUnresolved, 1);
  assert.equal(row.findings, null);
  assert.equal(row.fixed, null);
  assert.equal(warnings.length, 1);
});

test("a run-record= output line is read like its JSON", (t) => {
  const ledger = ledgerPath(t);
  assert.deepEqual(plan({ repo, record: `run-record=${opened}`, ledger }), ref);
});

test("a failed or cancelled review is recorded with its outcome and null counts, with a warning", (t) => {
  for (const outcome of ["failure", "cancelled"]) {
    const ledger = ledgerPath(t);
    start({ ref, ledger, now: t0 });
    const warnings: string[] = [];
    const row = finish({
      ref,
      ledger,
      now: t0,
      outcome,
      record: JSON.stringify({ ...reviewRecord, review: "not-reviewed" }),
      warn: (message) => warnings.push(message),
    });
    assert.equal(row.outcome, outcome);
    assert.equal(row.requiredUnresolved, null);
    assert.equal(row.held, null);
    assert.equal(row.durationMs, 0);
    assert.equal(warnings.length, 1);
  }
});

test("finishing a review that never started throws", (t) => {
  const ledger = ledgerPath(t);
  assert.throws(
    () => finish({ ref, ledger, now: t0, outcome: "success", record: "" }),
    /no started row/,
  );
});

test("the entry point refuses an empty repository or a non-integer pull request", () => {
  for (const [name, number] of [
    ["", "5"],
    ["owner", "5"],
    [repo, ""],
    [repo, "abc"],
    [repo, "1.5"],
    [repo, "0"],
    [repo, "-3"],
  ] as const)
    assert.throws(() => pullRequestRef(name, number), /must be/);
  assert.deepEqual(pullRequestRef(repo, "12"), { repo, number: 12 });
  assert.throws(
    () => main(["start"], { TARGET_REPO: "", REVIEW_PR: "5" }),
    /owner\/repo/,
  );
  assert.throws(() => main(["unknown"], {}), /usage/);
  assert.throws(() => main(["toString"], {}), /usage/);
});

// `coordinator/` cannot import this file, so its reader of the ledger (`automaticReviewFollows` in
// coordinator/source-association-request.ts) is a second implementation of `plan`'s ledger check. It must agree with
// `plan` on the rows this file's own writers (`start`, `finish`) wrote.
test("the coordinator's reader of the ledger agrees with plan on the rows the writers wrote", (t) => {
  const ledger = ledgerPath(t);
  const follows = (options: Partial<CliOptions>, number = ref.number) =>
    issueActivity({
      options: { issue: 7, runner: "sandcastle", ...options } as CliOptions,
      writers: undefined,
      sourceIssue: { repo, issue: 7 },
      createActivityTracker: () => undefined,
    }).reviewFollows?.({ publication: { pullRequest: { number } } });
  const agrees = (message: string, expected: boolean) => {
    assert.equal(
      plan({ repo, record: opened, ledger }) !== undefined,
      expected,
    );
    assert.equal(follows({ automaticReviewLedger: ledger }), expected, message);
  };
  agrees("no ledger yet", true);
  start({ ref: { repo, number: 99 }, ledger, now: t0 });
  agrees("another pull request's started row", true);
  start({ ref, ledger, now: t0 });
  agrees("a started row", false);
  finish({ ref, ledger, now: t0, outcome: "success", record: "", warn() {} });
  agrees("a finished row", false);
  assert.equal(
    follows({ automaticReviewLedger: ledger }, 5),
    true,
    "a pull request the ledger does not list",
  );
  assert.equal(follows({}), undefined, "no ledger option, no review follows");
});
