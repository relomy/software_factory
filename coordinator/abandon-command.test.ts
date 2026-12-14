// The `abandon` command line and how `status` shows an abandonment: no runner, writer, GitHub or model, usage on a
// malformed command, and a read-only status that offers the digest to attest.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { main } from "./cli.ts";
import { contentDigest, runAbandonCommand } from "./abandon.mjs";
import {
  abandon,
  exists,
  lockPathOf,
  strandedRunningRun,
  task,
  withEnvironment,
} from "./abandon-fixture.ts";
import {
  abandonedStatusTask,
  savedRecord,
  statusTask,
} from "./abandon-record-fixtures.ts";
import { fields, text } from "./shape-parsers.ts";

test("abandonment through the command line uses no runner, writer, GitHub or model", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const raw = await readFile(path, "utf8");
    const forbidden = (name: string) => () =>
      assert.fail(`${name} must not be used`);
    const output: string[] = [];
    const log = console.log;
    console.log = (line: string) => output.push(line);
    try {
      assert.equal(
        await main(
          [
            "abandon",
            "--state-dir",
            environment.stateDirectory,
            "--task-id",
            task.id,
            "--reason",
            "stranded",
            "--evidence",
            "notes",
            "--attest-stopped",
            "--expected-digest",
            contentDigest(raw),
          ],
          {
            createWriters: forbidden("writers"),
            createPhaseRunner: forbidden("phase runner"),
            createExploreGithub: forbidden("GitHub"),
            fetchIssue: forbidden("issue fetch"),
          },
        ),
        0,
      );
    } finally {
      console.log = log;
    }
    const printed = fields(JSON.parse(output.join("\n")), "the output");
    assert.equal(printed.outcome, "failed");
    assert.equal(fields(printed.event, "event").type, "operator-abandoned");
    assert.equal(savedRecord(await readFile(path, "utf8")).status, "failed");
    // Missing flags are a refusal, not a partial abandonment.
    const errors: string[] = [];
    const error = console.error;
    console.error = (line: string) => errors.push(line);
    try {
      assert.equal(await main(["abandon", "--task-id", task.id]), 1);
      assert.equal(await main(["abandon", "--bogus"]), 2);
    } finally {
      console.error = error;
    }
    assert.match(
      text(errors[0], "errors[0]"),
      /Abandonment not recorded: .*requires/u,
    );
    assert.match(text(errors[1], "errors[1]"), /^Usage: .*abandon/u);
  }));

for (const [name, args] of [
  [
    "a flag followed by another flag instead of its value",
    ["--task-id", "t", "--reason", "--attest-stopped"],
  ],
  ["a flag with no value at all", ["--task-id"]],
  ["a repeated flag", ["--task-id", "a", "--task-id", "b"]],
  ["an unknown argument", ["--surprise"]],
] satisfies [string, string[]][])
  test(`the abandon command rejects ${name} with usage and no work`, async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    assert.equal(await runAbandonCommand(args), 2);
    assert.match(
      text(errors.mock.calls[0]?.arguments[0], "the usage"),
      /Usage: .* abandon /u,
    );
  });

test("status shows the operator decision beside the preserved outcome, stays read-only, and offers the digest to attest", () =>
  withEnvironment(async (environment) => {
    const { stateDirectory } = environment;
    const { path } = await strandedRunningRun(environment);
    const status = async (...extra: string[]) => {
      const lines: string[] = [];
      const log = console.log;
      console.log = (line: string) => lines.push(line);
      try {
        await main(
          [
            "status",
            "--state-dir",
            stateDirectory,
            "--task-id",
            task.id,
            ...extra,
          ],
          { observeProcess: () => ({ exists: false, startedAt: null }) },
        );
      } finally {
        console.log = log;
      }
      return lines.join("\n");
    };
    const before = statusTask(await status("--json"));
    assert.equal(before.operatorAbandonment, null);
    assert.equal(
      before.contentDigest,
      contentDigest(await readFile(path, "utf8")),
    );
    await abandon(stateDirectory);
    const saved = await readFile(path, "utf8");
    const json = abandonedStatusTask(await status("--json"));
    assert.equal(json.saved.outcome, "failed");
    assert.equal(
      json.operatorAbandonment.reason,
      "coordinator crashed; inspected and stopped",
    );
    assert.equal(json.operatorAbandonment.priorOutcome, "running");
    assert.equal(json.operatorAbandonment.priorPhase, "review");
    assert.equal(
      json.operatorAbandonment.evidence,
      "operator-notes/2026-11-15",
    );
    assert.match(
      text(json.operatorAbandonment.limitation, "limitation"),
      /does not prove/u,
    );
    assert.equal(json.contentDigest, contentDigest(saved));
    const human = await status();
    assert.match(human, /Operator abandoned this execution/u);
    assert.match(human, /prior outcome running/u);
    assert.match(human, /not proof that processes or cleanup stopped/u);
    assert.equal(await readFile(path, "utf8"), saved);
    assert.equal(await exists(lockPathOf(stateDirectory)), false);
  }));
