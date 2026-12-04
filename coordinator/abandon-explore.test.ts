// Abandoning a stranded Explore run: a null termination becomes interrupted, every other termination and its facts
// stay, the refusals, and a retained report that can still be published. Fixture runner; never GitHub or a model.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { main } from "./cli.ts";
import { abandonExecution } from "./abandon.mjs";
import {
  exists,
  lockPathOf,
  operatorInput,
  withoutEvents,
} from "./abandon-fixture.ts";
import { operatorEvent, savedRecord } from "./abandon-record-fixtures.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import { fields } from "./shape-parsers.ts";
import type { Fields } from "./shape-parsers.ts";

/** What `strandedExplore` reads of a saved Explore record. */
type ParseExplore = (text: string) => { terminationReason: string | null };

// An Explore record as a crash would strand it, saved before any termination was decided.
async function strandedExplore(t: TestContext) {
  const f = await exploreFixture(t);
  let snapshot: { name: string; text: string } | undefined;
  const stateDirectory = join(f.args[2]!, "state");
  f.dependencies.createPhaseRunner = async () => ({
    async run() {
      const name = (await readdir(stateDirectory)).find((item) =>
        /^explore-.*\.json$/u.test(item)
      )!;
      snapshot = {
        name,
        text: await readFile(join(stateDirectory, name), "utf8"),
      };
      throw new Error("simulated crash");
    },
  });
  assert.equal(await main(f.args, f.dependencies), 1);
  const taskId = snapshot!.name.slice(0, -5);
  const path = join(stateDirectory, snapshot!.name);
  const finished = (JSON.parse as ParseExplore)(await readFile(path, "utf8"));
  assert.equal(
    (JSON.parse as ParseExplore)(snapshot!.text).terminationReason,
    null
  );
  await writeFile(path, snapshot!.text);
  return { f, stateDirectory, taskId, path, finished };
}

type Stranded = Awaited<ReturnType<typeof strandedExplore>>;

const abandonExplore = async (
  { stateDirectory, taskId, path }: Stranded,
  extra = {}
) =>
  abandonExecution({
    stateDirectory,
    ...operatorInput(await readFile(path, "utf8"), {
      taskId,
      expectedRunId: taskId,
    }),
    ...extra,
  });

test("a stranded Explore run with no termination becomes interrupted and keeps its investigation facts", async (t) => {
  const stranded = await strandedExplore(t);
  const before = savedRecord(await readFile(stranded.path, "utf8"));
  const result = await abandonExplore(stranded, {
    now: () => new Date("2026-11-15T12:00:00Z"),
  });
  const after = savedRecord(await readFile(stranded.path, "utf8"));
  assert.equal(after.terminationReason, "interrupted");
  assert.equal(after.endedAt, "2026-11-15T12:00:00.000Z");
  const { events, endedAt: _endedAt, terminationReason: _t, ...rest } = after;
  const {
    events: _e,
    endedAt: _a,
    terminationReason: _b,
    ...restBefore
  } = before;
  assert.deepEqual(rest, restBefore);
  // The accepted execution's activity attempt is kept as history; the abandonment is appended after it.
  assert.deepEqual(
    events.map((event) => event.type),
    ["activity-attempt-started", "operator-abandoned"]
  );
  assert.deepEqual(events.at(-1), result.event);
  const abandonment = operatorEvent(events[1]);
  assert.equal(abandonment.execution.kind, "explore");
  assert.equal(abandonment.execution.runId, stranded.taskId);
  assert.equal(abandonment.prior.outcome, null);
  assert.equal(after.finalEndedAt, undefined);
  assert.equal(
    fields(after.publication, "publication").status,
    "not-published"
  );
  assert.equal(after.history.length, before.history.length);
  assert.equal(await exists(lockPathOf(stranded.stateDirectory)), false);
  const { repositoryPath } = fields(after.runRepository, "runRepository");
  assert.ok(typeof repositoryPath === "string");
  assert.equal(await exists(repositoryPath), true);
});

test("every existing non-null Explore termination stays unchanged, with its errors, report and publication facts", async (t) => {
  const stranded = await strandedExplore(t);
  const base = savedRecord(await readFile(stranded.path, "utf8"));
  for (const terminationReason of [
    "normal",
    "deadline",
    "interrupted",
    "context-loading-failure",
    "repository-initialization-failure",
    "execution-failure",
  ]) {
    const saved = {
      ...base,
      terminationReason,
      investigationOutcome: "complete",
      error: `${terminationReason} error`,
      cleanupError: "Error: cleanup failed",
      repositoryError: "Cannot record retained run head",
      report: "<!-- software-factory-explore -->\nreport",
      publication: { status: "failed", attempts: 1, error: "GitHub down" },
      history: [{ phase: "exploration", result: { result: "complete" } }],
    };
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await writeFile(stranded.path, JSON.stringify(saved));
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await abandonExplore(stranded);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const after = savedRecord(await readFile(stranded.path, "utf8"));
    assert.equal(after.terminationReason, terminationReason);
    assert.deepEqual(
      withoutEvents({ ...after, endedAt: undefined }),
      withoutEvents({ ...saved, endedAt: undefined }),
      terminationReason
    );
    assert.equal(typeof after.endedAt, "string");
    const event = operatorEvent(after.events.at(-1));
    assert.equal(event.prior.outcome, terminationReason);
    assert.equal(event.prior.error, `${terminationReason} error`);
    assert.equal(event.prior.cleanupError, "Error: cleanup failed");
    assert.equal(event.prior.publicationStatus, "failed");
  }
});

test("Explore abandonment refuses on any lease and on a changed record, and a failed save keeps the prior record", async (t) => {
  const stranded = await strandedExplore(t);
  const before = await readFile(stranded.path, "utf8");
  const lock = lockPathOf(stranded.stateDirectory);
  await writeFile(lock, "garbage");
  await assert.rejects(abandonExplore(stranded), /single-active-task lease/u);
  assert.equal(await readFile(lock, "utf8"), "garbage");
  await rm(lock);
  await assert.rejects(
    abandonExplore(stranded, { expectedDigest: "1".repeat(64) }),
    /changed since it was inspected/u
  );
  await assert.rejects(
    abandonExplore(stranded, { expectedRunId: "explore-other" }),
    /supply it as --expected-run-id/u
  );
  await assert.rejects(
    abandonExplore(stranded, {
      save: async () => {
        throw new Error("disk full");
      },
    }),
    /disk full/u
  );
  assert.equal(await readFile(stranded.path, "utf8"), before);
  assert.equal(await exists(lock), false);
});

test("an Explore record that already carries an end time keeps it: the abandonment never overwrites it", async (t) => {
  const stranded = await strandedExplore(t);
  const base = savedRecord(await readFile(stranded.path, "utf8"));
  const earlier = "2026-01-01T00:00:00.000Z";
  await writeFile(
    stranded.path,
    JSON.stringify({
      ...base,
      terminationReason: "interrupted",
      endedAt: earlier,
    })
  );
  await abandonExplore(stranded, {
    now: () => new Date("2026-11-15T12:00:00Z"),
  });
  const after = savedRecord(await readFile(stranded.path, "utf8"));
  assert.equal(after.endedAt, earlier);
  assert.equal(after.events.at(-1)?.at, "2026-11-15T12:00:00.000Z");
});

for (const [name, change] of [
  ["a run identity that is not the task", { runId: "explore-another-run" }],
  ["a run identity that is missing", { runId: undefined }],
  ["a termination that is neither null nor text", { terminationReason: 7 }],
] satisfies [string, Fields][])
  test(`Explore abandonment refuses a record with ${name}, changing nothing`, async (t) => {
    const stranded = await strandedExplore(t);
    const base = savedRecord(await readFile(stranded.path, "utf8"));
    await writeFile(stranded.path, JSON.stringify({ ...base, ...change }));
    const before = await readFile(stranded.path, "utf8");
    await assert.rejects(
      abandonExecution({
        stateDirectory: stranded.stateDirectory,
        ...operatorInput(before, {
          taskId: stranded.taskId,
          expectedRunId: stranded.taskId,
        }),
      }),
      /unrecognized run identity or termination/u
    );
    assert.equal(await readFile(stranded.path, "utf8"), before);
    assert.equal(await exists(lockPathOf(stranded.stateDirectory)), false);
  });

test("a retained Explore report can still be published after abandonment without restarting investigation", async (t) => {
  const f = await exploreFixture(t);
  f.github.createComment = async () => {
    throw new Error("GitHub unavailable");
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  const saved = await f.saved();
  assert.equal(saved.publication.status, "failed");
  assert.ok(f.args[2]);
  const stateDirectory = join(f.args[2], "state");
  const path = join(stateDirectory, `${saved.runId}.json`);
  await abandonExecution({
    stateDirectory,
    ...operatorInput(await readFile(path, "utf8"), {
      taskId: saved.runId,
      expectedRunId: saved.runId,
    }),
  });
  const abandoned = savedRecord(await readFile(path, "utf8"));
  assert.equal(abandoned.terminationReason, saved.terminationReason);
  const posted: string[] = [];
  f.github.createComment = async (_issue, body) => {
    posted.push(body);
    return { id: 501, body };
  };
  const publish = [
    "explore",
    "publish",
    "--repo",
    f.args[2],
    "--issue",
    "9",
    "--run-id",
    saved.runId,
    "--state-dir",
    stateDirectory,
  ];
  assert.equal(
    await main(publish, {
      ...f.dependencies,
      createPhaseRunner: () => assert.fail("investigation must not restart"),
    }),
    // The saved normal termination is unchanged, so ordinary publication semantics (exit 0 once published) hold.
    0
  );
  const republished = savedRecord(await readFile(path, "utf8"));
  assert.equal(posted.length, 1);
  assert.equal(
    fields(republished.publication, "publication").status,
    "published"
  );
  assert.equal(republished.terminationReason, abandoned.terminationReason);
  assert.equal(republished.endedAt, abandoned.endedAt);
  assert.equal(
    republished.events.filter((event) => event.type === "operator-abandoned")
      .length,
    1
  );
});
