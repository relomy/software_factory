// Abandoning a stranded engine run: what the saved record keeps and gains, and how a failed save or an existing lease
// leaves it. No runner, GitHub or model.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import { contentDigest } from "./abandon.mjs";
import {
  abandon,
  exists,
  lockPathOf,
  strandedRunningRun,
  task,
  withEnvironment,
  withoutEvents,
} from "./abandon-fixture.ts";
import { operatorEvent, savedRecord } from "./abandon-record-fixtures.ts";
import { text } from "./shape-parsers.ts";

test("a stranded running engine run becomes failed with its prior phase, history and work retained", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const before = savedRecord(await readFile(path, "utf8"));
    const result = await abandon(environment.stateDirectory, {
      now: () => new Date("2026-11-15T12:00:00Z"),
    });
    const after = savedRecord(await readFile(path, "utf8"));
    assert.equal(after.status, "failed");
    assert.equal(after.currentPhase, "finished");
    assert.equal(after.failedPhase, "review");
    assert.equal(after.finishedAt, "2026-11-15T12:00:00.000Z");
    assert.match(
      text(after.error, "error"),
      /abandoned by the operator.*inspected and stopped/u,
    );
    // Unfinished started entries, the implementation result, repository, head and every other fact survive.
    assert.deepEqual(after.history, before.history);
    assert.equal(after.history.at(-1)?.status, "started");
    assert.deepEqual(after.runRepository, before.runRepository);
    assert.deepEqual(after.implementationReport, before.implementationReport);
    assert.equal(after.currentHead, before.currentHead);
    assert.equal(after.report, undefined);
    const added = after.events.slice(before.events.length).map(operatorEvent);
    assert.equal(added.length, 1);
    assert.ok(added[0]);
    assert.deepEqual(added[0], result.event);
    assert.equal(added[0].type, "operator-abandoned");
    assert.equal(added[0].at, "2026-11-15T12:00:00.000Z");
    assert.equal(added[0].reason, "coordinator crashed; inspected and stopped");
    assert.equal(added[0].execution.taskId, task.id);
    assert.equal(added[0].execution.kind, "engine");
    assert.match(
      text(added[0].execution.contentDigest, "contentDigest"),
      /^[a-f0-9]{64}$/u,
    );
    assert.equal(added[0].prior.outcome, "running");
    assert.equal(added[0].prior.phase, "review");
    assert.equal(added[0].attestation.stoppedWorkAttested, true);
    assert.equal(added[0].attestation.evidence, "operator-notes/2026-11-15");
    assert.equal(
      result.contentDigest,
      contentDigest(await readFile(path, "utf8")),
    );
    assert.equal(await exists(lockPathOf(environment.stateDirectory)), false);
    // Retained evidence stays; abandonment adds no temporary file, report or cleanup artifact.
    assert.equal(
      (await readdir(environment.stateDirectory)).some((name) =>
        /\.tmp$|report|\.lock$/u.test(name),
      ),
      false,
    );
  }));

test("every existing terminal engine outcome keeps its status, error, finish time, findings and report", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const running = savedRecord(await readFile(path, "utf8"));
    for (const status of [
      "failed",
      "checks-failed",
      "needs-human",
      "human-review",
      "triage",
      "readiness-complete",
    ]) {
      const saved = {
        ...running,
        status,
        currentPhase: "finished",
        finishedAt: "2026-11-14T08:00:00.000Z",
        error: `original ${status} error`,
        findings: [`${status} finding`],
        report: { status: "posted", url: "https://example.invalid/report" },
      };
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(path, JSON.stringify(saved));
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await abandon(environment.stateDirectory);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const after = savedRecord(await readFile(path, "utf8"));
      assert.deepEqual(withoutEvents(after), withoutEvents(saved), status);
      const event = operatorEvent(after.events.at(-1));
      assert.equal(event.type, "operator-abandoned");
      assert.equal(event.prior.outcome, status);
      assert.equal(event.prior.error, `original ${status} error`);
      assert.equal(event.prior.finishedAt, "2026-11-14T08:00:00.000Z");
    }
  }));

test("a failed atomic save reports failure, keeps the prior record, and releases the lease", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const before = await readFile(path, "utf8");
    await assert.rejects(
      abandon(environment.stateDirectory, {
        save: async () => {
          throw new Error("disk full");
        },
      }),
      /disk full/u,
    );
    assert.equal(await readFile(path, "utf8"), before);
    assert.equal(await exists(lockPathOf(environment.stateDirectory)), false);
    await abandon(environment.stateDirectory);
    assert.equal(savedRecord(await readFile(path, "utf8")).status, "failed");
  }));

test("any existing lease refuses promptly and is left untouched", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const before = await readFile(path, "utf8");
    const lock = lockPathOf(environment.stateDirectory);
    for (const contents of [
      "not json",
      JSON.stringify({ taskId: "old-task", pid: 999999, token: "retained" }),
      JSON.stringify({ taskId: task.id, pid: 999999, token: "its-own" }),
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(lock, contents);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        abandon(environment.stateDirectory),
        /single-active-task lease/u,
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      assert.equal(await readFile(lock, "utf8"), contents);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      assert.equal(await readFile(path, "utf8"), before);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await rm(lock);
    }
  }));
