// An Explore record is saved whole or not at all: a reader never sees half of it. The saves are the real ones, made
// through the Explore command by a scripted runner.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { main } from "./cli.ts";
import { withExploreFixture } from "./explore-activity-typed-fixtures.ts";
import { exploreFixture, publishArgs } from "./explore-publish-fixtures.ts";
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

// Makes the rename of an Explore record fail, as a failing disk would at that step, until `restore` is called. The
// synchronous save renames through `node:fs`, which a live-binding sync makes visible to its importers.
function failRecordRenames(t: TestContext) {
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (/^explore-.*\.json$/u.test(basename(to)))
      throw new Error("rename refused");
    rename(from, to);
  });
  syncBuiltinESMExports();
  const restore = () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
  t.after(restore);
  return restore;
}

const temporaryFiles = async (directory: string) =>
  (await readdir(directory)).filter((name) => name.endsWith(".tmp"));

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

test("a failed save of a running Explore run leaves the previous record and no temporary file", (t) =>
  withExploreFixture(async (fixture) => {
    const { canonical } = fixture;
    const seen: { before?: string; after?: string; failure?: unknown } = {};
    const seams = fixture.seams({
      async run(_phase, context) {
        assert.ok(isRunnerContext(context));
        await context.recordContinuation({ round: 1 });
        const name = (await readdir(canonical)).find((entry) =>
          /^explore-.*\.json$/u.test(entry),
        )!;
        seen.before = await readFile(join(canonical, name), "utf8");
        const restore = failRecordRenames(t);
        try {
          await context.recordContinuation({ round: 2 });
        } catch (error) {
          seen.failure = error;
        }
        restore();
        seen.after = await readFile(join(canonical, name), "utf8");
        return report;
      },
    });
    await fixture.run(fixture.args(), seams.dependencies);
    assert.match(String(seen.failure), /rename refused/u);
    assert.ok(seen.before);
    assert.equal(seen.after, seen.before);
    assert.deepEqual(await temporaryFiles(canonical), []);
  }));

test("a failed save of a publication retry leaves the previous record and no temporary file", async (t) => {
  const f = await exploreFixture(t);
  const create = f.github.createComment;
  f.github.createComment = async () => {
    throw new Error("GitHub unavailable");
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  f.github.createComment = create;
  const saved = await f.saved();
  const directory = join(f.args[2]!, "state");
  const path = join(directory, `${saved.runId}.json`);
  const before = await readFile(path, "utf8");
  failRecordRenames(t);
  await assert.rejects(
    main(publishArgs(f, saved), f.dependencies),
    /rename refused/u,
  );
  assert.equal(await readFile(path, "utf8"), before);
  assert.deepEqual(await temporaryFiles(directory), []);
});
