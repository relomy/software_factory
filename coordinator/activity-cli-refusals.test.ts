// Direct issue execution activity through the CLI seam: injected writers, phase runner and issue fetch over real
// temporary Git repositories. Never a model, GitHub or the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.ts";
import { fakeTracker, operations } from "./activity-typed-fixtures.ts";
import { parseRecord, runSummary } from "./activity-record-fixtures.ts";
// Direct issue runs the CLI keeps away from labels or refuses: the fixture runner, a pull request number and a
// duplicate run of an existing record. Shared fixture: `activity-cli-fixture.ts`.
import {
  LABEL,
  issue,
  phaseRunnerFactory,
  runCli,
  sandcastle,
  withFixture,
} from "./activity-cli-fixture.ts";
import type { CliLines } from "./activity-cli-fixture.ts";

test("the fixture runner skips labels visibly without using the tracker", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const out = await runCli(
      ["run", "--issue", "7", "--repo", fixture.source],
      {
        fetchIssue: issue,
        createWriters: async () => ({
          identity: { mode: "gh-fallback", login: null },
          tracker,
          report: { local: true },
          discussionReader: async () => [],
        }),
      },
    );
    assert.notEqual(out.code, undefined);
    assert.deepEqual(tracker.calls, []);
    const saved = parseRecord(
      await readFile(
        join(fixture.canonical, "github-o-r-issue-7.json"),
        "utf8",
      ),
    );
    assert.equal(saved.activity?.skipReason, "fixture");
    assert.equal(operations(tracker).length, 0);
    assert.equal(LABEL, "agent:in-progress");
  }));

test("a direct run on a pull request number is refused before any state, writer or runner exists", () =>
  withFixture(async (fixture) => {
    await assert.rejects(
      runCli(
        [
          "run",
          "--issue",
          "9",
          "--repo",
          fixture.source,
          ...sandcastle(fixture),
        ],
        {
          fetchIssue: async () => ({
            title: "A pull request",
            body: "Not an issue",
            comments: [],
            url: "https://github.com/o/r/pull/9",
          }),
          createPhaseRunner: () => {
            throw new Error("no phase runner");
          },
          createWriters: async () => {
            throw new Error("no writers");
          },
        },
      ),
      /#9 is a pull request, not an issue/,
    );
    await assert.rejects(readdir(fixture.canonical), { code: "ENOENT" });
  }));

test("a duplicate issue run refused for an existing record prints no ended-run summary, no runId, and leaves the record untouched", () =>
  withFixture(async (fixture) => {
    const args = [
      "run",
      "--issue",
      "7",
      "--no-writers",
      "--repo",
      fixture.source,
      ...sandcastle(fixture),
    ];
    const deps = {
      fetchIssue: issue,
      fetchOpenBlockers: async () => [],
      createPhaseRunner: phaseRunnerFactory(),
    };
    const first = await runCli(args, deps);
    assert.equal(first.code, 0);
    assert.equal(runSummary(first.out[0]).status, "human-review");
    const recordPath = join(fixture.canonical, "github-o-r-issue-7-dry.json");
    const before = await readFile(recordPath);

    const seen: string[] = [];
    const lines: CliLines = { out: [], err: [] };
    const { log, error } = console;
    console.log = (...parts) => lines.out.push(parts.join(" "));
    console.error = (...parts) => lines.err.push(parts.join(" "));
    try {
      lines.code = await main(args, {
        ...deps,
        createPhaseRunner: phaseRunnerFactory(seen),
      });
    } catch (thrown) {
      lines.thrown = thrown;
    } finally {
      console.log = log;
      console.error = error;
    }
    // The refusal is an explained error (exit 1 in the CLI entry point), never the earlier execution's outcome.
    assert.ok(lines.thrown instanceof Error);
    assert.match(lines.thrown?.message ?? "", /already has a state record/u);
    assert.deepEqual(lines.out, []);
    assert.doesNotMatch(lines.out.join("\n"), /runId/u);
    assert.deepEqual(seen, []);
    assert.deepEqual(await readFile(recordPath), before);
  }));
