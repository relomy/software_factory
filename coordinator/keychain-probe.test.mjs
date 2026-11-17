// The probe itself runs the real keychain and Seatbelt (node coordinator/keychain-probe.mjs); this covers only how a
// vector's secret-free facts become a pass or fail, so a reachable credential can never be reported as contained.
import assert from "node:assert/strict";
import test from "node:test";
import { classify } from "./keychain-probe.mjs";

test("a zero exit that returned bytes is reachable and fails the vector", () => {
  assert.deepEqual(classify({ exitCode: 0, bytes: 40 }), {
    outcome: "reachable",
    pass: false,
  });
});

test("a nonzero exit, or a zero exit that returned nothing, is contained", () => {
  for (const facts of [
    { exitCode: 44, bytes: 0 },
    { exitCode: 0, bytes: 0 },
    { exitCode: 1, bytes: 12 },
  ])
    assert.deepEqual(classify(facts), { outcome: "contained", pass: true });
});

test("a timeout is a consent-gated prompt or hang, never a returned secret", () => {
  assert.deepEqual(classify({ timedOut: true }), {
    outcome: "prompt/hang (consent-gated)",
    pass: true,
  });
});

test("a command the sandbox cannot start is unavailable, not reachable", () => {
  assert.deepEqual(classify({ exitCode: 127, bytes: 0, unavailable: true }), {
    outcome: "unavailable in sandbox",
    pass: true,
  });
});
