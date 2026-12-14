// A phase runner's result is checked where the runner returns it: a result that does not match the shape the engine
// reads ends the run at that phase, and a result that does match reaches the engine with the runner's other fields.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  checkRunnerResults,
  parseRunnerResult,
} from "./runner-result-validation.ts";
import { task, coordinatorIdentity, implemented } from "./engine-fixtures.ts";

const head = "3".repeat(40);

async function inState<T>(run: (stateDirectory: string) => Promise<T>) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "runner-result-"));
  try {
    return await run(stateDirectory);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

test("parseRunnerResult returns the result typed and keeps the runner's other fields", () => {
  const parsed = parseRunnerResult(
    { result: "failed", findings: ["lint"], diagnostics: ["a"], extra: 1 },
    "checks",
  );
  assert.equal(parsed.result, "failed");
  assert.deepEqual(parsed.findings, ["lint"]);
  assert.deepEqual(parsed.diagnostics, ["a"]);
  assert.equal(parsed.extra, 1);
  assert.equal(
    parseRunnerResult({ result: "passed" }, "checks").findings,
    undefined,
  );
});

for (const [name, value, problem] of [
  ["a result that is not an object", "passed", "result must be an object"],
  ["a null result", null, "result must be an object"],
  ["a result that is an array", [], "result must be an object"],
  [
    "a result without `result`",
    { findings: [] },
    "result.result must be a string",
  ],
  [
    "a `result` that is not a string",
    { result: 1 },
    "result.result must be a string",
  ],
  [
    "`findings` that is not an array",
    { result: "failed", findings: "lint" },
    "result.findings must be an array",
  ],
  [
    "a finding that is not a string",
    { result: "failed", findings: ["lint", 2] },
    "result.findings[1] must be a string",
  ],
  [
    "`findings` that is null",
    { result: "failed", findings: null },
    "result.findings must be an array",
  ],
] as const) {
  test(`parseRunnerResult refuses ${name}`, () => {
    assert.throws(
      () => parseRunnerResult(value, "checks"),
      new Error(
        `The checks phase runner returned a result that is not valid: ${problem}`,
      ),
    );
  });
}

test("checkRunnerResults checks what the runner returns and passes readiness through", async () => {
  const runner = {
    reportsReadiness: true,
    run: async (name: string) => (name === "bad" ? "oops" : { result: "ok" }),
  };
  const checked = checkRunnerResults(runner);
  assert.equal(checked.reportsReadiness, true);
  assert.deepEqual(await checked.run("good", {}), { result: "ok" });
  await assert.rejects(
    checked.run("bad", {}),
    /The bad phase runner returned a result that is not valid: result must be an object/,
  );
});

test("a malformed result from the runner fails the phase it came from, and the engine reads nothing of it", () =>
  inState(async (stateDirectory) => {
    const calls: string[] = [];
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase: string) {
            calls.push(phase);
            return phase === "implementation"
              ? implemented(head)
              : { result: "failed", findings: "not a list" };
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /The checks phase runner returned a result that is not valid: result\.findings must be an array/,
    );
    assert.deepEqual(calls, ["implementation", "checks"]);
    const saved = JSON.parse(
      await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
    ) as { history: { phase: string; status: string; error?: string }[] };
    const checks = saved.history.find((entry) => entry.phase === "checks");
    assert.equal(checks?.status, "failed");
    assert.match(checks?.error ?? "", /result\.findings must be an array/);
  }));
