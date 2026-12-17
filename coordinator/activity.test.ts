// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { createGhTracker } from "./gh.ts";
import { fakeGithubApp } from "./github-app-fake.ts";
import { openWriterSession } from "./writer-session.ts";
import {
  SOURCE,
  coordinatorIdentity,
  expectedStatus,
  outcomeOf,
  scenario,
  taskNamed,
} from "./activity-fixtures.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";
import { fakeTracker, operations } from "./activity-typed-fixtures.ts";
import { savedRecord } from "./activity-record-fixtures.ts";
import type { ActivityRecord } from "./activity-record-fixtures.ts";
import { text } from "./shape-parsers.ts";
import type { PhaseContext } from "./run-task-types.ts";
// Activity labels through the engine: the label lifecycle, each saved outcome against a control run, attention,
// and labels that are already correct. Shared fixture: `activity-run-fixture.ts`.
import {
  LABEL,
  activityFor,
  run,
  withDirectories,
} from "./activity-run-fixture.ts";

/** What the tracker observer saw saved when a label effect began. */
interface Seen {
  status?: unknown;
  association?: unknown;
  activity: ActivityRecord["activity"];
}

test("accepted execution is saved with its source association before the label is added, and ends from the saved terminal outcome before removal", () =>
  withDirectories(async ({ state }) => {
    const seen: { add?: Seen; remove?: Seen } = {};
    const tracker = fakeTracker({
      labels: ["bug", "triage"],
      observe: async (operation) => {
        if (operation === "add" || operation === "remove") {
          const saved = await savedRecord(state, "activity-task");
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
    assert.ok(seen.add?.activity?.attempt && seen.remove);
    assert.equal(seen.add.status, "running");
    assert.deepEqual(seen.add.association, SOURCE);
    assert.equal(seen.add.activity?.policy, "enabled");
    assert.equal(seen.add.activity?.label, LABEL);
    assert.match(
      text(seen.add.activity.attempt, "attempt"),
      /^[0-9a-f-]{36}$/u,
    );
    assert.equal(seen.add.activity?.sync?.status, "pending");
    assert.equal(seen.remove.status, "human-review");
    assert.equal(seen.remove.activity?.attempt, seen.add.activity?.attempt);
    // Unrelated labels survive both effects; only the named label moved.
    assert.deepEqual(tracker.labels, ["bug", "triage"]);
    const saved = await savedRecord(state, "activity-task");
    assert.equal(saved.activity?.sync?.status, "confirmed");
    assert.equal(saved.activity?.sync?.operation, "remove");
    assert.equal(saved.activity?.sync?.attempt, saved.activity?.attempt);
    assert.equal(
      tracker.calls.every((call) => call.repo === "o/r" && call.issue === 7),
      true,
    );
  }));

for (const name of [
  "human-review",
  "needs-human",
  "checks-failed",
  "failed",
] satisfies (keyof typeof expectedStatus)[]) {
  test(`activity ends at the saved ${name} outcome and the outcome matches a control run`, () =>
    withDirectories(async ({ root, state }) => {
      const tracker = fakeTracker();
      const { activity } = activityFor(state, tracker);
      const { result } = await run(name, state, { activity });
      const control = await run(name, join(root, "control"), {});

      const saved = await savedRecord(state, "activity-task");
      assert.equal(saved.status, expectedStatus[name]);
      assert.equal(tracker.labels.includes(LABEL), false);
      assert.equal(operations(tracker).includes("remove"), true);
      const controlSaved = await savedRecord(
        join(root, "control"),
        "activity-task",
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
      taskNamed("replacement"),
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
      { cwd: repo },
    );
    // openWriterSession refuses an App key under a temporary directory, so it lives in the operator's home.
    const tokenDirectory = await mkdtemp(
      join(homedir(), ".factory-activity-key-test-"),
    );
    try {
      const app = fakeGithubApp({ installedOn: ["o/r"] });
      const keyFile = await app.writeKey(tokenDirectory);
      const session = await openWriterSession(
        [
          "run",
          "--repo",
          repo,
          "--issue",
          "7",
          "--state-dir",
          state,
          "--unattended",
          ...["--writer-app-key-file", keyFile],
          ...["--writer-app-client-id", app.clientId],
          ...["--writer-app-slug", app.slug],
        ],
        {
          stateDirectory: state,
          fetch: app.fetch,
          gh: async (args) => {
            if (
              ["agent%3Aneeds-attention", "agent%3Ain-progress"].some((label) =>
                args.join(" ").includes(`labels/${label}`),
              ) &&
              !args.join(" ").includes("issues/7/labels")
            )
              throw Object.assign(
                new Error("gh api failed (exit 1): gh: Not Found (HTTP 404)"),
                { exitCode: 1, status: 404 },
              );
            return args.includes("--slurp") ? "[[]]" : "{}";
          },
        },
      );
      const { activity, warnings } = activityFor(state, undefined, {
        clearAttention: true,
        createTracker: () =>
          createGhTracker({
            secrets: session.secrets,
            repo: "o/r",
            gh: session.gh,
          }),
      });
      const runner = scenario("needs-human");
      let startDetail: unknown;
      const result = await runTask(
        taskNamed("activity-task"),
        {
          async run(phase, context) {
            const saved = await savedRecord(state, "activity-task");
            startDetail = saved.activity?.sync?.detail;
            return runner.run(phase, context);
          },
        },
        state,
        { activity, coordinatorIdentity },
      );
      assert.equal(result.status, "needs-human");
      assert.ok(startDetail !== undefined);
      assert.match(
        text(startDetail, "detail"),
        /agent:in-progress.*gh label create agent:in-progress/u,
      );
      const saved = await savedRecord(state, "activity-task");
      assert.ok(saved.activity?.attentionSync?.detail !== undefined);
      assert.match(
        text(saved.activity?.attentionSync?.detail, "detail"),
        /agent:needs-attention.*gh label create agent:needs-attention/u,
      );
      assert.match(
        warnings.join(" "),
        /agent:needs-attention.*gh label create agent:needs-attention/u,
      );
      assert.ok(session.gitAccess && session.gh);
      assert.equal(session.gitAccess.signal.aborted, false);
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
    const saved = await savedRecord(state, "activity-task");
    assert.equal(saved.activity?.sync?.operation, "remove");

    // A human removed the label while the run was working: nothing is left to remove.
    const absent = fakeTracker({ labels: ["bug"] });
    const inner = scenario("human-review");
    const runner = {
      run: async (phase: string, context: PhaseContext) => {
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
    const savedAbsent = await savedRecord(join(root, "other"), "absent-task");
    assert.equal(savedAbsent.activity?.sync?.status, "unchanged");
  }));
