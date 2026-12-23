// An Explore record is saved whole or not at all: a reader never sees half of it. The saves are the real ones, made
// through the Explore command by a scripted runner.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { withExploreFixture } from "./explore-activity-typed-fixtures.ts";
import { report } from "./fixtures/explore.ts";

interface RunnerContext {
  recordContinuation: (details: unknown) => Promise<void>;
}

// The scripted runner's context is typed for readiness only; the run hands it the recorders too.
function isRunnerContext(value: unknown): value is RunnerContext {
  return (
    typeof value === "object" &&
    value !== null &&
    "recordContinuation" in value &&
    typeof value.recordContinuation === "function"
  );
}

// A reader in its own thread, so its reads happen while the run is inside a save. It parses every record of the folder
// as admission does, and lists each one it cannot parse.
const READER = `
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { workerData, parentPort } = require("node:worker_threads");
const stop = new Int32Array(workerData.stop);
let scans = 0;
const unparsable = [];
while (Atomics.load(stop, 0) === 0) {
  for (const name of readdirSync(workerData.directory)) {
    if (!name.endsWith(".json")) continue;
    try {
      JSON.parse(readFileSync(join(workerData.directory, name), "utf8"));
    } catch (error) {
      unparsable.push(name + ": " + error.message);
    }
  }
  scans += 1;
}
parentPort.postMessage({ scans, unparsable });
`;

test("a reader that scans the folder while an Explore run saves again and again never sees a partial record", () =>
  withExploreFixture(async (fixture) => {
    const stop = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(READER, {
      eval: true,
      workerData: { directory: fixture.canonical, stop: stop.buffer },
    });
    const result = new Promise<{ scans: number; unparsable: string[] }>(
      (resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
      },
    );
    // Each continuation grows the record, and each is saved at once.
    const seams = fixture.seams({
      async run(_phase, context) {
        assert.ok(isRunnerContext(context));
        for (let round = 0; round < 80; round += 1)
          // oxlint-disable-next-line eslint/no-await-in-loop -- Save one at a time, as a run does.
          await context.recordContinuation({
            padding: String(round % 10).repeat(100_000),
          });
        return report;
      },
    });
    const out = await fixture.run(fixture.args(), seams.dependencies);
    Atomics.store(stop, 0, 1);
    const { scans, unparsable } = await result;
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.ok(scans > 0);
    assert.deepEqual(unparsable, []);
  }));
