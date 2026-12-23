// Abandonment against real second processes: an executing engine or Explore run and a competing abandonment exclude
// it until they release, and a crashed one needs simulated inspection and manual lease clearance. No runner, GitHub or
// model.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import { contentDigest } from "./abandon.ts";
import { listLeases } from "./lease.ts";
import {
  abandonCommand,
  abandonedEvents,
  exists,
  finishedEngineRecord,
  lock,
  read,
  record,
  startHolder,
  taskId,
  temporaryDirectory,
} from "./abandon-process-fixture.ts";
import { savedRecord } from "./abandon-record-fixtures.ts";
import { fields } from "./shape-parsers.ts";

test("an executing engine process makes abandonment fail promptly, and abandonment succeeds once it releases", async (t) => {
  const directory = await temporaryDirectory(t);
  const holder = startHolder(t, "engine", {
    stateDirectory: directory,
    taskId,
  });
  await holder.untilReady();
  const running = await readFile(record(directory), "utf8");
  assert.equal(savedRecord(running).status, "running");

  const refused = abandonCommand(directory, taskId, running);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /single-active-task lease.*task barrier-task/u);
  assert.equal(await readFile(record(directory), "utf8"), running);
  assert.equal(await exists(lock(directory)), true);

  holder.send("go");
  assert.deepEqual(await holder.exited, { code: 0, signal: null });
  const finished = await readFile(record(directory), "utf8");
  assert.equal(await exists(lock(directory)), false);
  const accepted = abandonCommand(directory, taskId, finished);
  assert.equal(accepted.status, 0, accepted.stderr);
  const after = await read(directory);
  // The terminal outcome the run saved stays; only the operator decision is added.
  assert.equal(after.status, savedRecord(finished).status);
  assert.equal(after.finishedAt, savedRecord(finished).finishedAt);
  assert.equal(abandonedEvents(after).length, 1);
});

test("competing abandonments are serialized: the loser is refused while the winner saves, and again afterwards", async (t) => {
  const directory = await temporaryDirectory(t);
  await finishedEngineRecord(directory);
  const original = await readFile(record(directory), "utf8");
  const holder = startHolder(t, "abandon", {
    stateDirectory: directory,
    taskId,
    reason: "winner",
    evidence: "notes/winner",
    attestStopped: true,
    expectedDigest: contentDigest(original),
  });
  await holder.untilReady();
  // The winner has validated the selected record and holds the lease, but has not saved.
  assert.equal(await readFile(record(directory), "utf8"), original);
  const concurrent = abandonCommand(directory, taskId, original);
  assert.equal(concurrent.status, 1);
  assert.match(concurrent.stderr, /single-active-task lease/u);
  assert.match(concurrent.stderr, /abandon-barrier-task/u);

  holder.send("go");
  assert.deepEqual(await holder.exited, { code: 0, signal: null });
  assert.equal(await exists(lock(directory)), false);
  const later = abandonCommand(directory, taskId, original);
  assert.equal(later.status, 1);
  assert.match(later.stderr, /changed since it was inspected/u);
  const after = await read(directory);
  assert.equal(abandonedEvents(after).length, 1);
  assert.equal(abandonedEvents(after)[0]?.reason, "winner");
});

test("malformed and stale leases refuse through a real process and are left in place", async (t) => {
  const directory = await temporaryDirectory(t);
  await finishedEngineRecord(directory);
  const saved = await readFile(record(directory), "utf8");
  for (const contents of [
    "{ not json",
    "",
    JSON.stringify({ taskId, pid: 2 ** 22 + 1, token: "stale" }),
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await writeFile(lock(directory), contents);
    const refused = abandonCommand(directory, taskId, saved);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /single-active-task lease/u);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    assert.equal(await readFile(lock(directory), "utf8"), contents);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    assert.equal(await readFile(record(directory), "utf8"), saved);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await rm(lock(directory));
  }
});

test("a failed save in a separate process reports failure, keeps the record and releases the lease", async (t) => {
  const directory = await temporaryDirectory(t);
  await finishedEngineRecord(directory);
  const saved = await readFile(record(directory), "utf8");
  const holder = startHolder(t, "abandon", {
    stateDirectory: directory,
    taskId,
    reason: "will fail to save",
    evidence: "notes/failure",
    attestStopped: true,
    expectedDigest: contentDigest(saved),
    failSave: true,
  });
  await holder.untilReady();
  assert.equal(abandonCommand(directory, taskId, saved).status, 1);
  holder.send("go");
  assert.equal((await holder.exited).code, 1);
  assert.equal(await holder.line(), "error simulated save failure");
  assert.equal(await readFile(record(directory), "utf8"), saved);
  assert.equal(await exists(lock(directory)), false);
  assert.equal(
    (await readdir(directory)).some((name) => name.endsWith(".tmp")),
    false,
  );
  assert.equal(abandonCommand(directory, taskId, saved).status, 0);
});

test("after a crashed engine process, abandonment needs simulated inspection and manual lease clearance", async (t) => {
  const directory = await temporaryDirectory(t);
  const holder = startHolder(t, "engine", {
    stateDirectory: directory,
    taskId,
  });
  await holder.untilReady();
  holder.send("crash");
  const { signal } = await holder.exited;
  assert.equal(signal, "SIGKILL");
  const stranded = await readFile(record(directory), "utf8");
  assert.equal(savedRecord(stranded).status, "running");
  // Lock absence is never inferred and a present lock is never taken over, whatever its process now is.
  const refused = abandonCommand(directory, taskId, stranded);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /single-active-task lease.*task barrier-task/u);
  assert.equal(await readFile(record(directory), "utf8"), stranded);
  // Simulated operator step: after inspecting and stopping descendants, the stale lease is cleared by hand.
  const stale = fields(
    JSON.parse(await readFile(lock(directory), "utf8")),
    "the lease",
  );
  assert.equal(stale.taskId, taskId);
  await rm(lock(directory));
  const accepted = abandonCommand(directory, taskId, stranded);
  assert.equal(accepted.status, 0, accepted.stderr);
  const after = await read(directory);
  assert.equal(after.status, "failed");
  assert.equal(after.failedPhase, savedRecord(stranded).currentPhase);
  assert.deepEqual(after.history, savedRecord(stranded).history);
  assert.equal(abandonedEvents(after).length, 1);
  assert.equal(await exists(lock(directory)), false);
});

for (const at of ["run", "publish"]) {
  test(`an executing Explore ${at === "run" ? "investigation" : "publication"} excludes abandonment, which then succeeds after release`, async (t) => {
    const holder = startHolder(t, "explore", { at });
    const [repo, state] = (await holder.untilReady()).map((line) =>
      line.slice(line.indexOf(" ") + 1),
    );
    assert.ok(repo !== undefined && state !== undefined);
    t.after(() => rm(repo, { recursive: true, force: true }));
    const file = (await readdir(state)).find((name) =>
      /^explore-.*\.json$/u.test(name),
    );
    assert.ok(file);
    const id = file.slice(0, -5);
    const running = await readFile(record(state, id), "utf8");
    const refused = abandonCommand(state, id, running, [
      "--expected-run-id",
      id,
    ]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /single-active-task lease/u);
    assert.equal(await readFile(record(state, id), "utf8"), running);

    holder.send("go");
    assert.deepEqual(await holder.exited, { code: 0, signal: null });
    const finished = await readFile(record(state, id), "utf8");
    const accepted = abandonCommand(state, id, finished, [
      "--expected-run-id",
      id,
    ]);
    assert.equal(accepted.status, 0, accepted.stderr);
    const after = await read(state, id);
    // A normal, published investigation stays exactly that; abandonment only adds its decision and end time.
    assert.equal(after.terminationReason, "normal");
    assert.equal(fields(after.publication, "publication").status, "published");
    assert.equal(abandonedEvents(after).length, 1);
  });
}

test("after a crashed Explore process, a null termination becomes interrupted only after manual lease clearance", async (t) => {
  const holder = startHolder(t, "explore", { at: "run" });
  const [repo, state] = (await holder.untilReady()).map((line) =>
    line.slice(line.indexOf(" ") + 1),
  );
  assert.ok(repo !== undefined && state !== undefined);
  t.after(() => rm(repo, { recursive: true, force: true }));
  holder.send("crash");
  assert.equal((await holder.exited).signal, "SIGKILL");
  const file = (await readdir(state)).find((name) =>
    /^explore-.*\.json$/u.test(name),
  );
  assert.ok(file);
  const id = file.slice(0, -5);
  const stranded = await readFile(record(state, id), "utf8");
  assert.equal(savedRecord(stranded).terminationReason, null);
  const refused = abandonCommand(state, id, stranded, [
    "--expected-run-id",
    id,
  ]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /single-active-task lease/u);
  // The crashed Explore held its repository's lease: the whole-directory abandonment names it and leaves it.
  const [stranding, ...others] = await listLeases(state);
  assert.ok(stranding && others.length === 0);
  assert.match(refused.stderr, /lease repo-lease\./u);
  await rm(stranding.path);
  const accepted = abandonCommand(state, id, stranded, [
    "--expected-run-id",
    id,
  ]);
  assert.equal(accepted.status, 0, accepted.stderr);
  const after = await read(state, id);
  assert.equal(after.terminationReason, "interrupted");
  assert.equal(typeof after.endedAt, "string");
  assert.equal(
    fields(after.publication, "publication").status,
    "not-published",
  );
  assert.deepEqual(await listLeases(state), []);
});
