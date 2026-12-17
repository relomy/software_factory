import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { runAutoReview } from "./auto-review.ts";

let directory = "";
let ledger = "";
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "auto-review-"));
  ledger = join(directory, "nested", "ledger.jsonl");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function run(args: string[], now = Date.parse("2026-12-17T10:00:00Z")) {
  let out = "";
  let err = "";
  const code = runAutoReview(args, {
    env: { FACTORY_AUTO_REVIEW_LEDGER: ledger },
    now: () => now,
    write: (text) => (out += text),
    writeError: (text) => (err += text),
  });
  return { code, out, err };
}
const file = (name: string, text: string) => {
  const path = join(directory, name);
  writeFileSync(path, text);
  return path;
};
const record = (pullRequest: unknown) =>
  JSON.stringify({
    schema: 2,
    target: { repository: "example/app", number: 5 },
    pullRequest,
  });
const rows = () =>
  readFileSync(ledger, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

test("plan prints the pull request of a published Implement run", () => {
  const result = run(["plan", file("r.json", record(9))]);
  assert.deepEqual(result, { code: 0, out: "example/app#9\n", err: "" });
});

test("plan reads the job output line form", () => {
  assert.equal(
    run(["plan", file("r.txt", `run-record=${record(9)}\n`)]).out,
    "example/app#9\n",
  );
});

test("plan plans nothing for a null pull request", () => {
  assert.deepEqual(run(["plan", file("r.json", record(null))]), {
    code: 0,
    out: "",
    err: "",
  });
});

test("plan warns and plans nothing for an empty record", () => {
  const result = run(["plan", file("r.json", "  \n")]);
  assert.equal(result.code, 0);
  assert.equal(result.out, "");
  assert.match(result.err, /warning: The run record is empty/u);
});

test("plan fails on malformed records", () => {
  for (const text of [
    "{nope",
    "[]",
    JSON.stringify({ schema: 1, pullRequest: 1 }),
    record("9"),
    record(0),
    JSON.stringify({ schema: 2, target: {}, pullRequest: 3 }),
  ]) {
    const result = run(["plan", file("r.json", text)]);
    assert.equal(result.code, 1, text);
    assert.equal(result.out, "");
  }
});

test("a pull request is never planned twice", () => {
  const path = file("r.json", record(9));
  assert.equal(run(["plan", path]).out, "example/app#9\n");
  run(["start", "example/app#9"]);
  assert.equal(run(["plan", path]).out, "");
  run(["record", "example/app#9", "failed"]);
  assert.equal(run(["plan", path]).out, "");
});

test("start appends a started row", () => {
  assert.equal(run(["start", "example/app#9"]).code, 0);
  assert.deepEqual(rows(), [
    {
      target: "example/app#9",
      event: "started",
      at: "2026-12-17T10:00:00.000Z",
    },
  ]);
  assert.equal(run(["start", "nonsense"]).code, 1);
});

test("record appends the outcome, duration and gate counts", () => {
  run(["start", "example/app#9"]);
  const review = file(
    "review.json",
    JSON.stringify({
      review: { requiredUnresolved: 2, optionalDeclined: 1 },
      findings: 4,
      fixed: 3,
    }),
  );
  const result = run(
    ["record", "example/app#9", "success", review],
    Date.parse("2026-12-17T10:02:30Z"),
  );
  assert.deepEqual(result, { code: 0, out: "", err: "" });
  assert.deepEqual(rows()[1], {
    target: "example/app#9",
    event: "outcome",
    at: "2026-12-17T10:02:30.000Z",
    outcome: "success",
    durationSeconds: 150,
    requiredUnresolved: 2,
    optionalDeclined: 1,
    findings: 4,
    fixed: 3,
  });
});

test("record writes null counts with a warning for a failed or cancelled review", () => {
  run(["start", "example/app#9"]);
  for (const outcome of ["failure", "cancelled"]) {
    const result = run(["record", "example/app#9", outcome]);
    assert.equal(result.code, 0);
    assert.match(result.err, /no findings or fixed count/u);
  }
  const [, failed = {}, cancelled = {}] = rows();
  assert.equal(failed.outcome, "failure");
  assert.equal(cancelled.outcome, "cancelled");
  assert.equal(failed.findings, null);
  assert.equal(failed.fixed, null);
  assert.equal(failed.requiredUnresolved, null);
});

test("record warns on an unreadable review record and still records", () => {
  run(["start", "example/app#9"]);
  const result = run(["record", "example/app#9", "success", file("b", "{x")]);
  assert.match(result.err, /unreadable/u);
  assert.equal(rows()[1]?.findings, null);
});

test("record without a started row warns and writes nothing", () => {
  run(["start", "example/app#1"]);
  const result = run(["record", "example/app#9", "success"]);
  assert.equal(result.code, 0);
  assert.match(result.err, /no started row for example\/app#9/u);
  assert.equal(rows().length, 1);
});

test("repoName checks a repository name", () => {
  assert.equal(run(["repoName", "example/app"]).code, 0);
  assert.equal(run(["repoName", "example/../app"]).code, 1);
  assert.equal(run(["repoName"]).code, 1);
});

test("an unknown command is a usage error", () => {
  const result = run(["nope"]);
  assert.equal(result.code, 2);
  assert.match(result.err, /Usage/u);
});
