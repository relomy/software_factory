// What abandonment refuses before it touches anything: missing operator input, a changed record, an unknown,
// mismatched or ambiguous execution identity, and a second abandonment. No runner, GitHub or model.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.ts";
import { abandonExecution, contentDigest } from "./abandon.ts";
import {
  abandon,
  exists,
  lockPathOf,
  operatorInput,
  strandedRunningRun,
  task,
  withEnvironment,
} from "./abandon-fixture.ts";
import { savedRecord } from "./abandon-record-fixtures.ts";
import type { Fields } from "./shape-parsers.ts";

test("refuses without a reason, attestation, evidence reference or expected digest, before touching anything", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const before = await readFile(path, "utf8");
    for (const [name, override] of [
      ["missing reason", { reason: undefined }],
      ["blank reason", { reason: "   " }],
      ["missing attestation", { attestStopped: undefined }],
      ["false attestation", { attestStopped: false }],
      ["missing evidence reference", { evidence: "" }],
      ["missing digest", { expectedDigest: undefined }],
      ["malformed digest", { expectedDigest: "abc" }],
      ["missing task id", { taskId: undefined }],
      ["unsafe task id", { taskId: "../elsewhere" }],
    ] satisfies [string, Fields][]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        abandonExecution({
          stateDirectory: environment.stateDirectory,
          ...operatorInput(before, override),
        }),
        /Abandonment requires/u,
        name,
      );
    }
    assert.equal(await readFile(path, "utf8"), before);
    assert.equal(await exists(lockPathOf(environment.stateDirectory)), false);
  }));

test("refuses a changed record, an unknown or mismatched identity, and a second abandonment", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const before = await readFile(path, "utf8");
    const attempt = (extra: Fields) =>
      abandonExecution({
        stateDirectory: environment.stateDirectory,
        ...operatorInput(before, extra),
      });
    await assert.rejects(
      attempt({ expectedDigest: "0".repeat(64) }),
      /changed since it was inspected/u,
    );
    await assert.rejects(
      attempt({ taskId: "no-such-task" }),
      /No saved state record exists for task no-such-task/u,
    );
    await assert.rejects(
      abandonExecution({
        stateDirectory: join(environment.stateDirectory, "absent"),
        ...operatorInput(before),
      }),
      /does not exist/u,
    );
    assert.equal(
      await exists(join(environment.stateDirectory, "absent")),
      false,
    );
    // An expected execution identity that the record does not carry.
    await assert.rejects(
      attempt({ expectedRunId: "someone-else" }),
      /carries no execution identity/u,
    );
    for (const [name, edit, pattern] of [
      [
        "record names another task",
        (state) => ({ ...state, taskId: "another-task" }),
        /task identity does not match/u,
      ],
      [
        "unknown execution kind",
        (state) => ({ ...state, kind: "mystery" }),
        /neither an engine nor an Explore/u,
      ],
      [
        "no status",
        ({ status: _status, ...state }) => state,
        /neither an engine nor an Explore/u,
      ],
      [
        "events that are not a list",
        (state) => ({ ...state, events: {} }),
        /wrong type/u,
      ],
      [
        "a history that is not a list",
        (state) => ({ ...state, history: "text" }),
        /wrong type/u,
      ],
      [
        "a publication that is not an object",
        (state) => ({ ...state, publication: "text" }),
        /wrong type/u,
      ],
    ] satisfies [string, (state: Fields) => Fields, RegExp][]) {
      const edited = JSON.stringify(edit(savedRecord(before)));
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(path, edited);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        attempt({ expectedDigest: contentDigest(edited) }),
        pattern,
        name,
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      assert.equal(await readFile(path, "utf8"), edited, name);
    }
    await writeFile(path, before);
    // A recorded diagnostics identity must be supplied and must match.
    const linked = savedRecord(before);
    linked.diagnosticsRunIds = ["run-1"];
    linked.events.push({ type: "diagnostics-linked", runId: "run-1" });
    const linkedText = JSON.stringify(linked);
    await writeFile(path, linkedText);
    const identified = (extra: Fields) =>
      attempt({ expectedDigest: contentDigest(linkedText), ...extra });
    await assert.rejects(identified({}), /supply it as --expected-run-id/u);
    await assert.rejects(
      identified({ expectedRunId: "run-2" }),
      /supply it as --expected-run-id/u,
    );
    assert.equal(await readFile(path, "utf8"), linkedText);
    const result = await identified({ expectedRunId: "run-1" });
    assert.equal(result.event.execution.runId, "run-1");
    await assert.rejects(
      abandon(environment.stateDirectory, { expectedRunId: "run-1" }),
      /already abandoned/u,
    );
    assert.equal(
      savedRecord(await readFile(path, "utf8")).events.filter(
        (event) => event.type === "operator-abandoned",
      ).length,
      1,
    );
  }));

test("the abandon command refuses a manually supplied ambiguous engine identity", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const state = savedRecord(await readFile(path, "utf8"));
    state.diagnosticsRunIds = ["run-1"];
    state.events.push({ type: "diagnostics-linked", runId: "run-2" });
    const raw = JSON.stringify(state);
    await writeFile(path, raw);
    const errors: string[] = [];
    const original = console.error;
    console.error = (line: string) => errors.push(line);
    try {
      assert.equal(
        await main([
          "abandon",
          "--state-dir",
          environment.stateDirectory,
          "--task-id",
          task.id,
          "--reason",
          "stranded",
          "--attest-stopped",
          "--expected-digest",
          contentDigest(raw),
          "--expected-run-id",
          "run-1",
        ]),
        1,
      );
    } finally {
      console.error = original;
    }
    assert.match(errors.join("\n"), /execution identity is ambiguous/u);
    assert.equal(await readFile(path, "utf8"), raw);
    assert.equal(await exists(lockPathOf(environment.stateDirectory)), false);
  }));
