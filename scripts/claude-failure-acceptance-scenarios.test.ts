import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  runFailureScenario,
  DEADLINE_MS,
  CLEANUP_MS,
} from "./claude-failure-acceptance.ts";
import { fields, text } from "../coordinator/shape-parsers.ts";
import { fixture } from "./claude-failure-acceptance-fixture.ts";

test("Sandcastle public toolCall stream triggers cancellation before the execution bound", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const running = runFailureScenario({ ...f, scenario: "engine-interruption" });
  await f.started;
  // Keep a broken observer bounded; expiry must never become acceptance evidence.
  if (!f.signal()?.aborted) t.mock.timers.tick(DEADLINE_MS);
  const result = await running;
  assert.equal(result.accepted, true);
  assert.equal(result.witness?.level, "native-bash-request");
  assert.equal(result.executionBoundExpired, undefined);
});

test("engine abort follows Bash witness, persists failed implementation, closes and releases lease", async (t) => {
  const f = await fixture(t);
  const result = await runFailureScenario({
    ...f,
    scenario: "engine-interruption",
  });
  assert.equal(result.accepted, true);
  assert.equal(result.error, "witness-interruption");
  assert.equal(result.close, "returned");
  assert.equal(result.lease, "released");
  assert.equal(result.publicationAttempts, 0);
  assert.equal(f.closeCalls(), 1);
  assert.equal((await f.state()).status, "failed");
  assert.match(
    text(result.cleanupProof, "cleanupProof"),
    /descendants.*unproven/u,
  );
  const harness = await readFile(join(f.root, "harness.json"), "utf8");
  assert.equal(fields(JSON.parse(harness), "harness.json").accepted, true);
});

test("Explore uses production deadline only after witnessed active native call and fake publication after cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const running = runFailureScenario({ ...f, scenario: "explore-deadline" });
  await f.started;
  t.mock.timers.tick(60_000);
  const result = await running;
  assert.equal(result.accepted, true);
  assert.equal(result.triggered, true);
  assert.equal(result.publicationAttempts, 1);
  assert.equal(f.closeCalls(), 1);
  assert.equal(result.lease, "released");
  const state = await f.state();
  assert.equal(state.terminationReason, "deadline");
  assert.ok(state.finalEndedAt);
  assert.match(text(state.report, "report"), /No usable partial report/u);
});

for (const scenario of ["engine-interruption", "explore-deadline"]) {
  test(`${scenario} rejects pre-witness provider failure without leaking exception text`, async (t) => {
    const f = await fixture(t, { noWitness: true });
    const result = await runFailureScenario({ ...f, scenario });
    assert.equal(result.accepted, false);
    assert.equal(result.witness, null);
    assert.equal(result.triggered, false);
    assert.equal(result.lease, "released");
    assert.equal(result.publicationAttempts, 0);
    assert.doesNotMatch(JSON.stringify(result), /private-provider-secret/u);
  });

  test(`${scenario} close failure preserves exclusion and blocks acceptance/publication`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = await fixture(t, { failClose: true });
    const running = runFailureScenario({ ...f, scenario });
    await f.started;
    if (scenario === "explore-deadline") t.mock.timers.tick(60_000);
    const result = await running;
    assert.equal(result.accepted, false);
    assert.equal(result.close, "failed");
    assert.equal(result.lease, "retained");
    assert.equal(result.publicationAttempts, 0);
    assert.ok((await f.state()).cleanupError);
    assert.equal(f.closeCalls(), 1);
  });
}

test("hung engine cleanup times out with sticky lease instead of accepting a later no-op close", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, { hangClose: true });
  const running = runFailureScenario({ ...f, scenario: "engine-interruption" });
  await f.closed;
  t.mock.timers.tick(CLEANUP_MS);
  const result = await running;
  assert.equal(result.accepted, false);
  assert.equal(result.close, "pending");
  assert.equal(result.lease, "retained");
  const { cleanupError } = await f.state();
  assert.match(text(cleanupError, "cleanupError"), /cleanup exceeded/u);
});

test("a real Explore deadline without a model witness remains rejected", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, { omitWitness: true });
  const running = runFailureScenario({ ...f, scenario: "explore-deadline" });
  await f.started;
  t.mock.timers.tick(60_000);
  const result = await running;
  assert.equal(result.state?.terminationReason, "deadline");
  assert.equal(result.witness, null);
  assert.equal(result.triggered, false);
  assert.equal(result.accepted, false);
  assert.equal(result.lease, "released");
});

test("execution bound aborts a stalled engine without fabricating a model witness", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, { omitWitness: true });
  const running = runFailureScenario({ ...f, scenario: "engine-interruption" });
  await f.started;
  t.mock.timers.tick(DEADLINE_MS);
  const result = await running;
  assert.equal(result.executionBoundExpired, true);
  assert.equal(result.witness, null);
  assert.equal(result.accepted, false);
  assert.equal(result.close, "returned");
  assert.equal(result.lease, "released");
});

test("Explore rejects a matching native event delivered after its deadline abort", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, { lateWitness: true });
  const running = runFailureScenario({ ...f, scenario: "explore-deadline" });
  await f.started;
  t.mock.timers.tick(60_000);
  const result = await running;
  assert.equal(result.state?.terminationReason, "deadline");
  assert.equal(result.witness, null);
  assert.equal(result.triggered, false);
  assert.equal(result.accepted, false);
});
