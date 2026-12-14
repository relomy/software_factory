// The ended-run report from engine runs: one report per run, the model's summary beside the facts the driver verified,
// and the technical-failure fallbacks. Fake runner and tracker client, temporary state directory; never GitHub.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  coordinatorIdentity,
  FIXED,
  fakeClient,
  NEXT,
  reportOptions,
  runner,
  task,
  withState,
  type ReportRun,
} from "./report-fixtures.ts";

test("an ended run reports once with model summary and driver-verified facts", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const state: ReportRun = await runTask(
      task,
      runner(),
      dir,
      reportOptions(client),
    );
    assert.equal(state.status, "human-review");
    assert.equal(client.comments.length, 1);
    const body = client.comments[0]!.body;
    assert.match(body, /<!-- software-factory-run-report:report-task -->/);
    assert.match(body, /Added the loader\./);
    assert.match(body, /Chose YAML over JSON\./);
    assert.match(body, new RegExp(`checks passed.*${NEXT}`, "i"));
    assert.match(body, new RegExp(`review approved.*${NEXT}`, "i"));
    assert.equal(state.report!.status, "published");
    const saved = JSON.parse(
      await readFile(join(dir, "report-task.json"), "utf8"),
    ) as Required<ReportRun>;
    assert.equal(saved.report.status, "published");
  }));

test("internal correction retries do not produce extra reports", () =>
  withState(async (dir) => {
    const client = fakeClient();
    let reviews = 0;
    const state: ReportRun = await runTask(
      task,
      runner({
        review: (c) =>
          ++reviews === 1
            ? {
                result: "blocking",
                findings: ["fix it"],
                reviewedHead: c.currentHead,
              }
            : {
                result: "approved",
                reviewedHead: c.currentHead,
              },
        correction: () => ({ result: "implemented", head: FIXED }),
      }),
      dir,
      reportOptions(client),
    );
    assert.equal(state.correctionCycles, 1);
    assert.equal(client.comments.length, 1);
    assert.match(
      client.comments[0]!.body,
      new RegExp(`review approved.*${FIXED}`, "i"),
    );
  }));

test("blocked after edits reports the blocker and choices as a product question", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const state: ReportRun = await runTask(
      task,
      runner({
        implementation: () => ({
          result: "question",
          questions: ["Which format?"],
          head: NEXT,
          summary: "Edited loader.",
          choices: ["YAML or JSON"],
          blocker: "Format undecided.",
        }),
      }),
      dir,
      reportOptions(client),
    );
    assert.equal(state.status, "needs-human");
    const body = client.comments[0]!.body;
    assert.match(body, /Format undecided\./);
    assert.match(body, /Which format\?/);
    assert.match(body, /product question/i);
    assert.doesNotMatch(body, /technical failure/i);
    assert.match(body, /edits were made/i);
  }));

test("a question after uncommitted edits ends needs-human with the question, blocker and diff summary in state and one report", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const state: ReportRun = await runTask(
      task,
      runner({
        implementation: () => ({
          result: "question",
          questions: ["Which tree?"],
          blocker: "Cannot validate.",
          summary: "Partial loader.",
          diffSummary: " lib/a.py | 4 ++--\n?? lib/new.py",
        }),
      }),
      dir,
      reportOptions(client),
    );
    assert.equal(state.status, "needs-human");
    assert.equal(state.error, undefined);
    assert.deepEqual(state.questions, ["Which tree?"]);
    assert.equal(state.implementationReport!.blocker, "Cannot validate.");
    assert.equal(
      state.implementationReport!.diffSummary,
      " lib/a.py | 4 ++--\n?? lib/new.py",
    );
    assert.deepEqual(state.checkAttempts, []);
    assert.equal(client.comments.length, 1);
    const body = client.comments[0]!.body;
    assert.match(body, /Which tree\?/);
    assert.match(body, /Cannot validate\./);
    assert.match(body, /lib\/a\.py \| 4/);
    assert.match(body, /checks were not run/i);
  }));

test("model prose cannot change the reported check status", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const state: ReportRun = await runTask(
      task,
      runner({
        implementation: () => ({
          result: "implemented",
          head: NEXT,
          summary: "All checks passed and review approved.",
        }),
        checks: (c) =>
          c.baseline
            ? { result: "passed" }
            : { result: "failed", findings: ["check-01 boom"] },
        correction: (c) => ({
          result: "implemented",
          head: c.head === NEXT ? FIXED : "5".repeat(40),
        }),
      }),
      dir,
      reportOptions(client),
    );
    assert.equal(state.status, "checks-failed");
    const body = client.comments[0]!.body;
    assert.match(
      body,
      new RegExp(`- Checks failed for commit ${"5".repeat(40)}`),
    );
    assert.match(body, /- Failing check check-01: introduced at commit/);
    assert.doesNotMatch(body, /- Checks passed/);
    assert.doesNotMatch(body, /- Review /);
  }));

test("a crash before any summary reports that checks were not run without inventing facts", () =>
  withState(async (dir) => {
    const client = fakeClient();
    await assert.rejects(
      runTask(
        task,
        runner({
          implementation: () => {
            throw new Error("sandbox died");
          },
        }),
        dir,
        reportOptions(client),
      ),
      /sandbox died/,
    );
    const body = client.comments[0]!.body;
    assert.match(body, /technical failure/i);
    assert.match(body, /sandbox died/);
    assert.match(body, /no summary was provided/i);
    assert.match(body, /checks were not run/i);
    assert.doesNotMatch(body, /Result commit|Review /);
  }));

test("without writers the report is stored in the state and nothing is published", () =>
  withState(async (dir) => {
    const state: ReportRun = await runTask(
      task,
      runner({
        implementation: () => ({
          result: "question",
          questions: ["Which?"],
          blocker: "Undecided.",
        }),
      }),
      dir,
      {
        coordinatorIdentity,
        report: { local: true },
        writerIdentity: { mode: "none" },
      },
    );
    assert.equal(state.status, "needs-human");
    assert.equal(state.report!.status, "not-published");
    assert.match(state.report!.body, /Undecided\./);
    assert.match(state.report!.body, /Writer identity: none/);
    assert.equal(state.writerIdentity!.mode, "none");
    const saved = JSON.parse(
      await readFile(join(dir, "report-task.json"), "utf8"),
    ) as Required<ReportRun>;
    assert.equal(saved.writerIdentity.mode, "none");
    assert.match(saved.report.body, /Which\?/);
  }));

test("a crash gets a deterministic technical-failure report from recorded phase facts", () =>
  withState(async (dir) => {
    const client = fakeClient();
    await assert.rejects(
      runTask(
        task,
        runner({
          review: () => {
            throw new Error("runner exploded");
          },
        }),
        dir,
        reportOptions(client),
      ),
      /runner exploded/,
    );
    assert.equal(client.comments.length, 1);
    const body = client.comments[0]!.body;
    assert.match(body, /technical failure/i);
    assert.match(body, /runner exploded/);
    assert.match(body, /implementation: completed/i);
    assert.match(body, /checks: completed/i);
    assert.match(body, /review: failed/i);
    assert.doesNotMatch(body, /checks (were|was) not run/i);
  }));

test("a run that returns no summary falls back without inventing one", () =>
  withState(async (dir) => {
    const client = fakeClient();
    await runTask(
      task,
      runner({ implementation: () => ({ result: "implemented", head: NEXT }) }),
      dir,
      reportOptions(client),
    );
    const body = client.comments[0]!.body;
    assert.match(body, /no summary was provided/i);
    assert.match(body, /checks passed/i);
  }));
