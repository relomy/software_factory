// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { main } from "./cli.ts";
import { exploreFixture, type PhaseContext } from "./explore-fixtures.ts";
import { report } from "./fixtures/explore.ts";
import { acquireLease, releaseLease } from "./lease.ts";

test("deadline abort rejection and unconfirmed close cannot publish a report or release exclusion", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered: () => void;
  const started = new Promise<void>((yes) => {
    entered = yes;
  });
  f.dependencies.createPhaseRunner = async () => ({
    run(_phase, { signal }: PhaseContext) {
      entered();
      return new Promise((_, no) =>
        signal.addEventListener("abort", () => no(new Error("abort rejected"))),
      );
    },
    async close() {
      throw new Error("kill sent without confirmed exit");
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  await assert.rejects(running, /kill sent without confirmed exit/);
  assert.equal(f.published.length, 0);
  assert.equal((await f.saved()).terminationReason, "deadline");
  await assert.rejects(
    acquireLease(f.args.at(-1)!, "next"),
    /single-active-task lease/,
  );
});

test("deadline aborts investigation and publishes a failure notice with a nonzero end", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let signal: AbortSignal;
  let closed = false;
  f.dependencies.createPhaseRunner = async () => ({
    run(_phase, context: PhaseContext) {
      signal = context.signal;
      entered();
      return new Promise(() => {});
    },
    async close() {
      closed = true;
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  assert.equal(signal!.aborted, true);
  assert.equal(closed, true);
  assert.equal(f.published.length, 1);
  assert.match(f.published[0]!, /\*\*Outcome:\*\* ⏱ Timed out/);
  assert.match(f.published[0]!, /No usable partial report/);
  const state = await f.saved();
  assert.equal(state.terminationReason, "deadline");
  assert.equal(state.investigationOutcome, null);
  assert.equal(state.publication.status, "published");
});

test("deadline publishes the latest usable saved milestone without rescue investigation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let investigations = 0;
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase, context: PhaseContext) {
      investigations++;
      await writeFile(
        join(context.draftDirectory, "0001.json"),
        JSON.stringify(report),
      );
      await writeFile(
        join(context.draftDirectory, "9999.json"),
        JSON.stringify(report),
      );
      await writeFile(
        join(context.draftDirectory, "10000.json"),
        JSON.stringify({
          ...report,
          findings:
            "Latest observation: parser.test.mjs rejects empty input; transport remains untested.",
        }),
      );
      await writeFile(
        join(context.draftDirectory, "0003.json"),
        '{"findings":"unfinished',
      );
      await writeFile(
        join(context.draftDirectory, "10001.json"),
        JSON.stringify({ result: "complete", findings: "not self-contained" }),
      );
      await writeFile(
        join(context.draftDirectory, "10002.json"),
        JSON.stringify({ ...report, findings: "x".repeat(60001) }),
      );
      entered();
      return new Promise(() => {});
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  assert.equal(investigations, 1);
  assert.match(
    f.published[0]!,
    /\*\*Outcome:\*\* ⏱ Timed out[^]*Verdict: none \(partial\)/,
  );
  assert.match(f.published[0]!, /Latest observation/);
  assert.match(f.published[0]!, /transport remains untested/);
  const state = await f.saved();
  assert.equal(state.terminationReason, "deadline");
  assert.equal(state.investigationOutcome, null);
  assert.equal(state.publication.status, "published");
  assert.match(state.latestDraft, /10000.json/);
});

test("deadline ignores unusable drafts and publishes an explicit absence of findings", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase, context: PhaseContext) {
      await writeFile(
        join(context.draftDirectory, "0001.json"),
        JSON.stringify({
          result: "complete",
          findings: "unsupported assertion",
        }),
      );
      entered();
      return new Promise(() => {});
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  assert.match(f.published[0]!, /No usable partial report/);
  assert.doesNotMatch(f.published[0]!, /unsupported assertion/);
  const state = await f.saved();
  assert.equal(state.publication.status, "published");
  assert.equal(state.terminationReason, "deadline");
  assert.equal(state.investigationOutcome, null);
});

// The investigation finishes just inside the deadline, which then expires during the confirmed close.
async function deadlineDuringClose(
  t: TestContext,
  { draft, findings }: { draft?: boolean; findings?: string } = {},
) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  const finished = { ...report, findings: findings ?? report.findings };
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase, context: PhaseContext) {
      if (draft)
        await writeFile(
          join(context.draftDirectory, "0001.json"),
          JSON.stringify({ ...report, findings: "An older observation." }),
        );
      // Ten seconds short of the deadline, so it expires inside the close's own 30-second window.
      t.mock.timers.tick(30 * 60_000 - 10_000);
      return finished;
    },
    async close() {
      t.mock.timers.tick(10_000);
    },
  });
  const code = await main(f.args, f.dependencies);
  const stateDirectory = f.args.at(-1);
  assert.ok(stateDirectory);
  const lease = await acquireLease(stateDirectory, "next");
  await releaseLease(lease, "next");
  return { code, f, state: await f.saved() };
}

for (const [name, draft] of [
  ["no saved draft", false],
  ["an older saved draft", true],
] as const)
  test(`a deadline during the close of a finished investigation publishes its report, with ${name}`, async (t) => {
    const { code, f, state } = await deadlineDuringClose(t, { draft });
    assert.equal(code, 1);
    assert.equal(f.published.length, 1);
    const [published] = f.published;
    assert.ok(published);
    assert.match(published, /explicitly rejects empty input/u);
    assert.doesNotMatch(published, /Timed out|partial|An older observation/u);
    assert.equal(state.report, published);
    assert.equal(state.latestDraft, undefined);
    assert.equal(state.investigationOutcome, "complete");
    assert.equal(state.terminationReason, "deadline");
    assert.equal(state.publication.status, "published");
    assert.equal(state.cleanupError, undefined);
  });

test("a deadline during the close leaves a report too large for GitHub saved and unpublished", async (t) => {
  const { f, state } = await deadlineDuringClose(t, {
    findings: "x".repeat(60_000),
  });
  assert.deepEqual(f.published, []);
  assert.ok(state.report.length > 60_000);
  assert.equal(state.publication.status, "failed");
  assert.match(state.publication.error, /exceeds GitHub comment size/u);
});
