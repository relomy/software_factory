// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";
import { createGhTracker } from "./gh.mjs";
import { acquireLease, releaseLease } from "./lease.mjs";
import { writerAccess } from "./writer-access.mjs";
import {
  SOURCE,
  coordinatorIdentity,
  expectedStatus,
  fakeTracker,
  operations,
  outcomeOf,
  savedState,
  scenario,
  taskNamed,
} from "./activity-fixtures.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

const LABEL = "agent:in-progress";

async function withDirectories(body) {
  const root = await mkdtemp(join(tmpdir(), "factory-activity-"));
  try {
    await body({ root, state: join(root, "state") });
  } finally {
    await chmod(join(root, "state"), 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

// An activity request for a run whose state directory is the canonical one.
function activityFor(state, tracker, extra = {}) {
  const warnings = [];
  return {
    warnings,
    activity: {
      source: SOURCE,
      createTracker: () => tracker,
      canonicalDirectory: state,
      warn: (message) => warnings.push(message),
      ...extra,
    },
  };
}

async function run(
  name,
  state,
  options = {},
  task = taskNamed("activity-task")
) {
  const calls = [];
  const result = await runTask(task, scenario(name, calls), state, {
    coordinatorIdentity,
    ...options,
  }).catch((error) => ({ error }));
  return { result, calls };
}

test("accepted execution is saved with its source association before the label is added, and ends from the saved terminal outcome before removal", () =>
  withDirectories(async ({ state }) => {
    const seen = {};
    const tracker = fakeTracker({
      labels: ["bug", "triage"],
      observe: async (operation) => {
        if (operation === "add" || operation === "remove") {
          const saved = await savedState(state, "activity-task");
          seen[operation] = {
            status: saved.status,
            association: saved.sourceAssociation,
            activity: saved.activity,
          };
        }
      },
    });
    const { activity } = activityFor(state, tracker);
    const { result } = await run("human-review", state, { activity });

    assert.equal(result.status, "human-review");
    assert.deepEqual(operations(tracker), [
      "read",
      "add",
      "read",
      "read",
      "remove",
      "read",
    ]);
    assert.equal(seen.add.status, "running");
    assert.deepEqual(seen.add.association, SOURCE);
    assert.equal(seen.add.activity.policy, "enabled");
    assert.equal(seen.add.activity.label, LABEL);
    assert.match(seen.add.activity.attempt, /^[0-9a-f-]{36}$/u);
    assert.equal(seen.add.activity.sync.status, "pending");
    assert.equal(seen.remove.status, "human-review");
    assert.equal(seen.remove.activity.attempt, seen.add.activity.attempt);
    // Unrelated labels survive both effects; only the named label moved.
    assert.deepEqual(tracker.labels, ["bug", "triage"]);
    const saved = await savedState(state, "activity-task");
    assert.equal(saved.activity.sync.status, "confirmed");
    assert.equal(saved.activity.sync.operation, "remove");
    assert.equal(saved.activity.sync.attempt, saved.activity.attempt);
    assert.equal(
      tracker.calls.every((call) => call.repo === "o/r" && call.issue === 7),
      true
    );
  }));

for (const name of ["human-review", "needs-human", "checks-failed", "failed"]) {
  test(`activity ends at the saved ${name} outcome and the outcome matches a control run`, () =>
    withDirectories(async ({ root, state }) => {
      const tracker = fakeTracker();
      const { activity } = activityFor(state, tracker);
      const { result } = await run(name, state, { activity });
      const control = await run(name, join(root, "control"), {});

      const saved = await savedState(state, "activity-task");
      assert.equal(saved.status, expectedStatus[name]);
      assert.equal(tracker.labels.includes(LABEL), false);
      assert.equal(operations(tracker).includes("remove"), true);
      const controlSaved = await savedState(
        join(root, "control"),
        "activity-task"
      );
      assert.deepEqual(outcomeOf(saved), outcomeOf(controlSaved));
      if (name === "failed") {
        assert.match(String(result.error), /phase exploded/);
        assert.match(String(control.result.error), /phase exploded/);
      }
    }));
}

test("implementation attention follows the ended outcome and clears when a replacement is accepted", () =>
  withDirectories(async ({ state }) => {
    const attention = "agent:needs-attention";
    const tracker = fakeTracker({ labels: ["bug"] });
    const { activity } = activityFor(state, tracker, { clearAttention: true });
    const failed = await run("needs-human", state, { activity });
    assert.equal(failed.result.status, "needs-human");
    assert.deepEqual(tracker.labels, ["bug", attention]);

    const replaced = await run(
      "human-review",
      state,
      { activity },
      taskNamed("replacement")
    );
    assert.equal(replaced.result.status, "human-review");
    assert.deepEqual(tracker.labels, ["bug"]);
  }));

// A real unattended session over a stand-in `gh` that answers the way gh does: a missing label is a 404.
test("a missing attention label warns and leaves unattended GitHub access available", () =>
  withDirectories(async ({ root, state }) => {
    const repo = createScratchRepo(join(root, "source"));
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://github.com/o/r.git"],
      { cwd: repo }
    );
    // writerAccess refuses a token under a temporary directory, so it lives in the operator's home.
    const tokenDirectory = await mkdtemp(
      join(homedir(), ".factory-activity-token-test-")
    );
    try {
      const tokenFile = join(tokenDirectory, "token");
      await writeFile(tokenFile, "synthetic-writer-canary\n", { mode: 0o600 });
      const session = await writerAccess(
        [
          "run",
          "--repo",
          repo,
          "--issue",
          "7",
          "--state-dir",
          state,
          "--unattended",
          "--writer-token-file",
          tokenFile,
        ],
        {
          stateDirectory: state,
          gh: async (args) => {
            if (
              ["agent%3Aneeds-attention", "agent%3Ain-progress"].some((label) =>
                args.join(" ").includes(`labels/${label}`)
              ) &&
              !args.join(" ").includes("issues/7/labels")
            )
              throw Object.assign(
                new Error("gh api failed (exit 1): gh: Not Found (HTTP 404)"),
                { exitCode: 1, status: 404 }
              );
            return args.includes("--slurp") ? "[[]]" : "{}";
          },
        }
      );
      const { activity, warnings } = activityFor(state, undefined, {
        clearAttention: true,
        createTracker: () => createGhTracker({ repo: "o/r", gh: session.gh }),
      });
      const runner = scenario("needs-human");
      let startDetail;
      const result = await runTask(
        taskNamed("activity-task"),
        {
          async run(phase, context) {
            const saved = await savedState(state, "activity-task");
            startDetail = saved.activity.sync.detail;
            return runner.run(phase, context);
          },
        },
        state,
        { activity, coordinatorIdentity }
      );
      assert.equal(result.status, "needs-human");
      assert.match(
        startDetail,
        /agent:in-progress.*gh label create agent:in-progress/u
      );
      const saved = await savedState(state, "activity-task");
      assert.match(
        saved.activity.attentionSync.detail,
        /agent:needs-attention.*gh label create agent:needs-attention/u
      );
      assert.match(
        warnings.join(" "),
        /agent:needs-attention.*gh label create agent:needs-attention/u
      );
      assert.equal(session.access.signal.aborted, false);
      await session.gh(["api", "repos/o/r/issues/7/comments"]);
    } finally {
      await rm(tokenDirectory, { recursive: true, force: true });
    }
  }));

test("a label that is already present needs no add, and one already absent at the end needs no remove", () =>
  withDirectories(async ({ root, state }) => {
    const present = fakeTracker({ labels: ["bug", LABEL] });
    const { activity } = activityFor(state, present);
    await run("human-review", state, { activity });
    assert.deepEqual(operations(present), ["read", "read", "remove", "read"]);
    const saved = await savedState(state, "activity-task");
    assert.equal(saved.activity.sync.operation, "remove");

    // A human removed the label while the run was working: nothing is left to remove.
    const absent = fakeTracker({ labels: ["bug"] });
    const inner = scenario("human-review");
    const runner = {
      run: async (phase, context) => {
        if (phase === "implementation") absent.labels.splice(0);
        return inner.run(phase, context);
      },
    };
    const other = activityFor(join(root, "other"), absent, {
      canonicalDirectory: join(root, "other"),
    });
    await runTask(taskNamed("absent-task"), runner, join(root, "other"), {
      coordinatorIdentity,
      activity: other.activity,
    });
    assert.deepEqual(operations(absent), ["read", "add", "read", "read"]);
    const savedAbsent = await savedState(join(root, "other"), "absent-task");
    assert.equal(savedAbsent.activity.sync.status, "unchanged");
  }));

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
    const saved = await savedState(state, "activity-task");
    assert.deepEqual(saved.sourceAssociation, SOURCE);
    assert.equal(saved.activity.policy, "skipped");
    assert.equal(saved.activity.skipReason, "alternate-state-directory");
    assert.match(
      warnings.join("\n"),
      /agent:in-progress.*skipped.*alternate/su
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
    const aliases = {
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
      aliases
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
      const saved = await savedState(real, "activity-task");
      assert.equal(saved.activity.policy, "enabled", name);
      assert.equal(operations(tracker).includes("add"), true, name);
    }
    // The shared directory lease: an alias cannot take the lease an alias holds.
    const lock = await acquireLease(join(root, "link", "nested"), "holder");
    await assert.rejects(
      acquireLease(join(root, "real", "..", "real", "nested"), "other"),
      /single-active-task lease/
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
      const saved = await savedState(state, "activity-task");
      assert.equal(saved.activity.skipReason, "scope-unverifiable");
      assert.match(warnings.join("\n"), /could not be verified/);
    } finally {
      await chmod(locked, 0o700);
    }
  }));

for (const [name, skipReason] of [
  ["missing association", "missing-association"],
  ["no-writers", "no-writers"],
  ["fixture", "fixture"],
]) {
  test(`${name} skips labels visibly without any credential lookup, and an association is still saved`, () =>
    withDirectories(async ({ state }) => {
      const warnings = [];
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
      const saved = await savedState(state, "activity-task");
      assert.equal(saved.activity.policy, "skipped");
      assert.equal(saved.activity.skipReason, skipReason);
      assert.equal(
        saved.sourceAssociation,
        name === "missing association" ? undefined : saved.sourceAssociation
      );
      assert.match(warnings.join("\n"), new RegExp(skipReason));
    }));
}

test("a run without any activity request is unchanged and saves no activity fields", () =>
  withDirectories(async ({ state }) => {
    const { result } = await run("human-review", state);
    assert.equal(result.status, "human-review");
    const saved = await savedState(state, "activity-task");
    assert.equal(saved.activity, undefined);
    assert.equal(saved.sourceAssociation, undefined);
  }));

test("a supported resume gets a fresh correlated attempt and keeps earlier activity evidence", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker();
    const { activity } = activityFor(state, tracker);
    const first = await run("checks-failed", state, { activity });
    assert.equal(first.result.status, "checks-failed");
    const firstSaved = await savedState(state, "activity-task");
    const firstAttempt = firstSaved.activity.attempt;

    const resumed = await run("human-review", state, {
      activity,
      resumeChecks: true,
    });
    assert.equal(resumed.result.status, "human-review");
    const saved = await savedState(state, "activity-task");
    assert.notEqual(saved.activity.attempt, firstAttempt);
    assert.equal(saved.activity.sync.attempt, saved.activity.attempt);
    assert.deepEqual(
      saved.activityHistory.map((entry) => entry.attempt),
      [firstAttempt]
    );
    assert.equal(saved.activityHistory[0].sync.operation, "remove");
    assert.equal(
      saved.events.filter((event) => event.type === "activity-attempt-started")
        .length,
      2
    );
    assert.deepEqual(
      operations(tracker).filter((operation) => operation !== "read"),
      ["add", "remove", "add", "remove"]
    );
    assert.equal(tracker.labels.includes(LABEL), false);
  }));

test("the saved writer identity stays in state and a skipped run's output identity is unchanged", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker();
    const { activity } = activityFor(state, tracker);
    const writerIdentity = { mode: "gh-fallback", login: "operator" };
    await run("human-review", state, { activity, writerIdentity });
    const saved = await savedState(state, "activity-task");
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
    assert.match(
      result.error.message,
      /saved with source issue o\/r#7 but o\/other#99 was supplied/
    );
    assert.equal(
      await readFile(join(state, "activity-task.json"), "utf8"),
      bytes
    );
    assert.equal(tracker.calls.length, before);
  }));
