// Issue activity through the engine entry paths (manual task files, explicit --source-issue, both supported
// resumes) at the CLI seam: injected phase runner and label transport over real temporary Git repositories.
// Never a model, GitHub or the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fakeTracker, operations } from "./activity-typed-fixtures.ts";
import { text } from "./shape-parsers.ts";
// The source issue of a manual task at the CLI seam: validation, --source-issue, alternate and aliased state
// directories, the fixture runner and status. Shared fixture: `activity-entry-fixture.ts`.
import {
  dependencies,
  readJson,
  runCli,
  withFixture,
} from "./activity-entry-fixture.ts";
import type { TransportRequest } from "./activity-entry-fixture.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("the missing-hooks error names the fix and the source checkout", () =>
  withFixture(async (fixture) => {
    git(fixture.source, "config", "core.hooksPath", ".husky/_");
    await runCli(fixture.args(), dependencies({ tracker: fakeTracker() }));
    const saved = await readJson(fixture.statePath());
    const error = text(saved.error, "error");
    assert.ok(error.includes(`npm run setup\` in ${fixture.source}`), error);
  }));

test("a legacy content pin is refused as an invalid source issue", () =>
  withFixture(
    async (fixture) => {
      const tracker = fakeTracker();
      const built: TransportRequest[] = [];
      const out = await runCli(
        fixture.args(),
        dependencies({ tracker, built }),
      );
      assert.ok(out.thrown instanceof Error);
      assert.match(String(out.thrown?.message), /sourceIssue/);
      assert.deepEqual(built, []);
    },
    {
      sourceIssue: {
        repository: "o/r",
        issueNumber: 7,
        title: "t",
        body: "b",
      },
    },
  ));

test("an invalid input.sourceIssue is refused before anything is saved or written", () =>
  withFixture(
    async (fixture) => {
      const tracker = fakeTracker();
      const out = await runCli(fixture.args(), dependencies({ tracker }));
      assert.ok(out.thrown instanceof Error);
      assert.match(String(out.thrown?.message), /sourceIssue/);
      assert.deepEqual(tracker.calls, []);
      await assert.rejects(readFile(fixture.statePath()), { code: "ENOENT" });
    },
    { sourceIssue: { repo: "not a repo", issue: 0 } },
  ));

test("--source-issue supplies the association for a task file and agrees or conflicts with input.sourceIssue", () =>
  withFixture(
    async (fixture) => {
      const tracker = fakeTracker();
      const out = await runCli(
        fixture.args("--source-issue", "9"),
        dependencies({ tracker }),
      );
      assert.equal(out.code, 0, out.err.join("\n"));
      assert.deepEqual(
        (await readJson(fixture.statePath())).sourceAssociation,
        { repo: "o/r", issue: 9 },
      );
      assert.equal(operations(tracker).includes("add"), true);
      assert.equal(tracker.calls[0]?.issue, 9);
    },
    { sourceIssue: null },
  ));

test("a --source-issue that differs from input.sourceIssue, or is combined with --issue, is refused before any state exists", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const conflict = await runCli(
      fixture.args("--source-issue", "other/repo#9"),
      dependencies({ tracker }),
    );
    assert.ok(conflict.thrown instanceof Error);
    assert.match(String(conflict.thrown?.message), /differs/);
    const direct = await runCli(
      ["run", "--issue", "7", "--source-issue", "7", "--repo", fixture.source],
      dependencies({ tracker }),
    );
    assert.ok(direct.thrown instanceof Error);
    assert.match(String(direct.thrown?.message), /--source-issue/);
    await assert.rejects(readFile(fixture.statePath()), { code: "ENOENT" });
    assert.deepEqual(tracker.calls, []);
  }));

test("an alternate state directory runs a manual task with a printed and saved skip and no transport", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const built: TransportRequest[] = [];
    const out = await runCli(
      fixture.args("--state-dir", fixture.alternate),
      dependencies({ tracker, built }),
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.deepEqual(built, []);
    assert.match(out.err.join("\n"), /skipped \(alternate-state-directory/);
    const saved = await readJson(fixture.statePath(fixture.alternate));
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 7 });
    assert.equal(saved.activity?.skipReason, "alternate-state-directory");
  }));

test("the fixture runner keeps its isolation: the association is saved and no transport is built", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const built: TransportRequest[] = [];
    const out = await runCli(
      ["run", "--task", fixture.taskPath, "--state-dir", fixture.alternate],
      dependencies({ tracker, built }),
    );
    assert.notEqual(out.code, undefined);
    assert.deepEqual(built, []);
    const saved = await readJson(fixture.statePath(fixture.alternate));
    assert.equal(saved.activity?.skipReason, "fixture");
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 7 });
  }));

test("status never creates an activity attempt or touches the transport", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const first = await runCli(fixture.args(), dependencies({ tracker }));
    assert.equal(first.code, 0);
    const before = await readFile(fixture.statePath(), "utf8");
    const callsBefore = tracker.calls.length;
    const status = await runCli(
      ["status", "--task-id", "manual-one", "--state-dir", fixture.canonical],
      dependencies({ tracker }),
    );
    assert.equal(status.thrown, undefined);
    assert.equal(await readFile(fixture.statePath(), "utf8"), before);
    assert.equal(tracker.calls.length, callsBefore);
  }));

test("a physical alias of the canonical directory stays managed for a manual task", () =>
  withFixture(async (fixture) => {
    await mkdir(
      join(fixture.root, "home", ".local", "share", "software-factory"),
      {
        recursive: true,
      },
    );
    await mkdir(fixture.canonical);
    await symlink(fixture.canonical, join(fixture.root, "canonical-link"));
    const tracker = fakeTracker();
    const out = await runCli(
      fixture.args("--state-dir", join(fixture.root, "canonical-link")),
      dependencies({ tracker }),
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    const saved = await readJson(fixture.statePath());
    assert.equal(saved.activity?.policy, "enabled");
    assert.equal(operations(tracker).includes("add"), true);
  }));
