import assert from "node:assert/strict";
import { test } from "node:test";
import { collectEvidence } from "./cirunner-evidence.mjs";

const revision = "a".repeat(40);
const summary = (tests = 2, skipped = 0, fail = 0) =>
  `# tests ${tests}\n# pass ${tests - skipped - fail}\n# fail ${fail}\n# cancelled 0\n# skipped ${skipped}\n# todo 0\n`;
function fixture(changed = {}) {
  const calls = [];
  const execute = (command, args) => {
    calls.push([command, args]);
    let stdout = "";
    if (args.includes("rev-parse")) stdout = revision;
    if (args.includes("status")) stdout = changed.dirty ? " M file" : "";
    if (command === "/bin/bash")
      stdout = (changed.skipLine ?? "") + summary(500, changed.fullSkips ?? 0);
    if (command === process.execPath) stdout = changed.target ?? summary();
    return { status: changed.failed && command === "npm" ? 1 : 0, stdout };
  };
  return { execute, calls };
}

test("macOS accepts only the explicitly Linux-only full-suite skip", () => {
  const skipLine =
    "ok 42 - read-only validation preserves failing tests against sibling, harness and dependency mutation # SKIP\n";
  const { execute } = fixture({ fullSkips: 1, skipLine });
  assert.equal(
    collectEvidence(revision, execute, () => {}, "darwin").passed,
    true
  );
  assert.throws(
    () => collectEvidence(revision, execute, () => {}, "linux"),
    /SKIP/
  );
  for (const name of ["required Seatbelt test", "unknown test"]) {
    const bad = fixture({
      fullSkips: 1,
      skipLine: `ok 42 - ${name} # SKIP unavailable\n`,
    });
    assert.throws(
      () => collectEvidence(revision, bad.execute, () => {}, "darwin"),
      /SKIP unavailable/
    );
  }
  const targeted = fixture({
    target:
      "ok 1 - required Seatbelt test # SKIP unavailable\n" + summary(2, 1),
  });
  assert.throws(
    () => collectEvidence(revision, targeted.execute, () => {}, "darwin"),
    /SKIP unavailable/
  );
});

test("resume recollects revision-bound full and targeted evidence without any prior report", () => {
  const { execute, calls } = fixture();
  const report = collectEvidence(revision, execute);
  assert.equal(report.revision, revision);
  assert.equal(report.passed, true);
  assert.equal(report.targeted.tests, 2);
  assert.ok(
    calls.some(([cmd, args]) => cmd === "npm" && args.includes("setup"))
  );
  assert.ok(calls.some(([cmd, args]) => cmd === "/bin/bash"));
  assert.ok(
    calls.some(([, args]) =>
      args.includes("coordinator/check-temp-seatbelt.test.mjs")
    )
  );
});

test("failed, skipped, missing and mismatched checks never authorize installation", () => {
  for (const changed of [
    { failed: true },
    { fullSkips: 1 },
    { target: summary(2, 1) },
    { target: summary(2, 0, 1) },
    { target: summary(1) },
    { target: "" },
    { dirty: true },
  ]) {
    const { execute } = fixture(changed);
    const reports = [];
    assert.throws(() =>
      collectEvidence(revision, execute, (report) => {
        reports.push(structuredClone(report));
      })
    );
    assert.ok(reports.length > 0);
    assert.ok(reports.every((report) => report.passed === false));
  }
  const { execute, calls } = fixture();
  assert.throws(
    () => collectEvidence("b".repeat(40), execute),
    /revision mismatch/
  );
  assert.equal(calls.length, 1);
});

test("a revision change during checks invalidates otherwise successful fresh evidence", () => {
  const { execute } = fixture();
  let heads = 0;
  assert.throws(
    () =>
      collectEvidence(revision, (command, args) => {
        if (args.includes("rev-parse") && heads++ > 0)
          return { status: 0, stdout: "b".repeat(40) };
        return execute(command, args);
      }),
    /revision mismatch/
  );
});

test("the streamed collector executes rather than silently granting an empty success", async () => {
  const { readFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-", revision],
    {
      input: readFileSync(new URL("./cirunner-evidence.mjs", import.meta.url)),
      encoding: "utf8",
      env: { ...process.env, HOME: "/invalid-resume-home" },
    }
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must collect as cirunner/);
});
