// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, rm, stat, symlink } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";
import { acquireLease, releaseLease } from "./lease.ts";
import { SOURCE } from "./activity-fixtures.ts";
import { fakeTracker, operations } from "./activity-typed-fixtures.ts";
import { savedRecord } from "./activity-record-fixtures.ts";
// Which runs the engine manages: alternate and aliased state directories, skips, runs without a request, and
// supported resumes with their source association. Shared fixture: `activity-run-fixture.ts`.
import {
  LABEL,
  activityFor,
  run,
  withDirectories,
} from "./activity-run-fixture.ts";

test("alternate state directories execute and publish normally with a printed and saved skip", () =>
  withDirectories(async ({ root, state }) => {
    const tracker = fakeTracker();
    const canonical = join(root, "canonical");
    const { activity, warnings } = activityFor(state, tracker, {
      canonicalDirectory: canonical,
      createTracker: () => {
        throw new Error("no credential lookup for a skipped run");
      },
    });
    const { result } = await run("human-review", state, { activity });
    assert.equal(result.status, "human-review");
    assert.deepEqual(tracker.calls, []);
    const saved = await savedRecord(state, "activity-task");
    assert.deepEqual(saved.sourceAssociation, SOURCE);
    assert.equal(saved.activity?.policy, "skipped");
    assert.equal(saved.activity?.skipReason, "alternate-state-directory");
    assert.match(
      warnings.join("\n"),
      /agent:in-progress.*skipped.*alternate/su,
    );
    // The absent canonical directory was not created just to skip.
    await assert.rejects(stat(canonical), { code: "ENOENT" });
  }));

test("default, absolute, relative, parent-traversal and ancestor-symlink aliases of the canonical directory are managed", () =>
  withDirectories(async ({ root, state }) => {
    await mkdir(state, { recursive: true });
    const real = join(root, "real", "nested");
    await mkdir(real, { recursive: true });
    await symlink(join(root, "real"), join(root, "link"));
    const aliases: Record<string, [string, string]> = {
      absolute: [join(root, "real", "nested"), join(root, "real", "nested")],
      "parent traversal": [
        join(root, "real", "..", "real", "nested"),
        join(root, "real", "nested"),
      ],
      "ancestor symlink": [
        join(root, "link", "nested"),
        join(root, "real", "nested"),
      ],
      relative: [
        relative(process.cwd(), join(root, "real", "nested")),
        join(root, "real", "nested"),
      ],
    };
    for (const [name, [stateDirectory, canonicalDirectory]] of Object.entries(
      aliases,
    )) {
      const tracker = fakeTracker();
      const { activity } = activityFor(stateDirectory, tracker, {
        canonicalDirectory,
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await rm(join(real, "activity-task.json"), { force: true });
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await run("human-review", stateDirectory, { activity });
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const saved = await savedRecord(real, "activity-task");
      assert.equal(saved.activity?.policy, "enabled", name);
      assert.equal(operations(tracker).includes("add"), true, name);
    }
    // The shared directory lease: an alias cannot take the lease an alias holds.
    const lock = await acquireLease(join(root, "link", "nested"), "holder");
    await assert.rejects(
      acquireLease(join(root, "real", "..", "real", "nested"), "other"),
      /single-active-task lease/,
    );
    await releaseLease(lock, "holder");
  }));

test("an identity-inspection failure warns and skips instead of guessing or failing the run", () =>
  withDirectories(async ({ root, state }) => {
    const locked = join(root, "locked");
    await mkdir(join(locked, "inner"), { recursive: true });
    await chmod(locked, 0o000);
    try {
      const tracker = fakeTracker();
      const { activity, warnings } = activityFor(state, tracker, {
        canonicalDirectory: join(locked, "inner"),
      });
      const { result } = await run("human-review", state, { activity });
      assert.equal(result.status, "human-review");
      assert.deepEqual(tracker.calls, []);
      const saved = await savedRecord(state, "activity-task");
      assert.equal(saved.activity?.skipReason, "scope-unverifiable");
      assert.match(warnings.join("\n"), /could not be verified/);
    } finally {
      await chmod(locked, 0o700);
    }
  }));

for (const [name, skipReason] of [
  ["missing association", "missing-association"],
  ["no-writers", "no-writers"],
  ["fixture", "fixture"],
] satisfies [string, string][]) {
  test(`${name} skips labels visibly without any credential lookup, and an association is still saved`, () =>
    withDirectories(async ({ state }) => {
      const warnings: string[] = [];
      let lookups = 0;
      const { result } = await run("human-review", state, {
        activity: {
          source: name === "missing association" ? undefined : SOURCE,
          skipReason,
          canonicalDirectory: state,
          createTracker: () => {
            lookups += 1;
          },
          warn: (message) => warnings.push(message),
        },
      });
      assert.equal(result.status, "human-review");
      assert.equal(lookups, 0);
      const saved = await savedRecord(state, "activity-task");
      assert.equal(saved.activity?.policy, "skipped");
      assert.equal(saved.activity?.skipReason, skipReason);
      assert.equal(
        saved.sourceAssociation,
        name === "missing association" ? undefined : saved.sourceAssociation,
      );
      assert.match(warnings.join("\n"), new RegExp(skipReason));
    }));
}

test("a run without any activity request is unchanged and saves no activity fields", () =>
  withDirectories(async ({ state }) => {
    const { result } = await run("human-review", state);
    assert.equal(result.status, "human-review");
    const saved = await savedRecord(state, "activity-task");
    assert.equal(saved.activity, undefined);
    assert.equal(saved.sourceAssociation, undefined);
  }));

test("a supported resume gets a fresh correlated attempt and keeps earlier activity evidence", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker();
    const { activity } = activityFor(state, tracker);
    const first = await run("checks-failed", state, { activity });
    assert.equal(first.result.status, "checks-failed");
    const firstSaved = await savedRecord(state, "activity-task");
    const firstAttempt = firstSaved.activity?.attempt;

    const resumed = await run("human-review", state, {
      activity,
      resumeChecks: true,
    });
    assert.equal(resumed.result.status, "human-review");
    const saved = await savedRecord(state, "activity-task");
    assert.notEqual(saved.activity?.attempt, firstAttempt);
    assert.equal(saved.activity?.sync?.attempt, saved.activity?.attempt);
    assert.deepEqual(
      saved.activityHistory?.map((entry) => entry.attempt),
      [firstAttempt],
    );
    assert.equal(saved.activityHistory?.[0]?.sync?.operation, "remove");
    assert.equal(
      saved.events.filter((event) => event.type === "activity-attempt-started")
        .length,
      2,
    );
    assert.deepEqual(
      operations(tracker).filter((operation) => operation !== "read"),
      ["add", "remove", "add", "remove"],
    );
    assert.equal(tracker.labels.includes(LABEL), false);
  }));

test("the saved writer identity stays in state and a skipped run's output identity is unchanged", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker();
    const { activity } = activityFor(state, tracker);
    const writerIdentity = { mode: "gh-fallback", login: "operator" } as const;
    await run("human-review", state, { activity, writerIdentity });
    const saved = await savedRecord(state, "activity-task");
    assert.deepEqual(saved.writerIdentity, writerIdentity);
  }));

test("a source association different from the saved one is refused before the resume changes anything", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker();
    const first = activityFor(state, tracker);
    await run("checks-failed", state, { activity: first.activity });
    const other = activityFor(state, tracker, {
      source: { repo: "o/other", issue: 99 },
    });
    const before = tracker.calls.length;
    const bytes = await readFile(join(state, "activity-task.json"), "utf8");
    const { result } = await run("human-review", state, {
      activity: other.activity,
      resumeChecks: true,
    });
    assert.ok(result.error instanceof Error);
    assert.match(
      result.error.message,
      /saved with source issue o\/r#7 but o\/other#99 was supplied/,
    );
    assert.equal(
      await readFile(join(state, "activity-task.json"), "utf8"),
      bytes,
    );
    assert.equal(tracker.calls.length, before);
  }));
