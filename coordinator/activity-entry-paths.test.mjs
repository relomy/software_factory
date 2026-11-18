// Issue activity through the engine entry paths (manual task files, explicit --source-issue, both supported
// resumes) at the CLI seam: injected phase runner and label transport over real temporary Git repositories.
// Never a model, GitHub or the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.mjs";
import { coordinatorIdentity } from "./cli-fixture-identity.mjs";
import { fakeTracker, operations, outcomeOf } from "./activity-fixtures.mjs";

const LABEL = "agent:in-progress";
const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

async function withFixture(
  body,
  { sourceIssue = { repo: "o/r", issue: 7 } } = {}
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-act-entry-"))
  );
  const home = process.env.HOME;
  try {
    const source = join(root, "source");
    git(root, "init", "-q", "-b", "main", source);
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    git(source, "remote", "add", "origin", "https://github.com/o/r.git");
    await writeFile(
      join(source, ".factory.json"),
      JSON.stringify({ checks: ["true"], setup: ["true"] })
    );
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const head = git(source, "rev-parse", "HEAD");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    process.env.HOME = join(root, "home");
    const canonical = join(
      root,
      "home",
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    const taskPath = join(root, "task.json");
    const writeTask = (input = {}) =>
      writeFile(
        taskPath,
        JSON.stringify({
          id: "manual-one",
          title: "Manual",
          request: "Do it.",
          input: { head, ...(sourceIssue ? { sourceIssue } : {}), ...input },
        })
      );
    await writeTask();
    await body({
      root,
      source,
      head,
      canonical,
      taskPath,
      writeTask,
      alternate: join(root, "alt"),
      statePath: (directory = canonical) => join(directory, "manual-one.json"),
      args: (...extra) => [
        "run",
        "--task",
        taskPath,
        "--repo",
        source,
        "--runner",
        "sandcastle",
        "--model",
        "m",
        "--codex-home",
        codexHome,
        "--branch",
        "factory/manual-one",
        ...extra,
      ],
    });
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

async function runCli(args, deps) {
  const lines = { out: [], err: [] };
  const { log, error } = console;
  console.log = (...parts) => lines.out.push(parts.join(" "));
  console.error = (...parts) => lines.err.push(parts.join(" "));
  try {
    lines.code = await main(args, { coordinatorIdentity, ...deps });
  } catch (caught) {
    lines.thrown = caught;
  } finally {
    console.log = log;
    console.error = error;
  }
  return lines;
}

// A phase runner recording the phases it ran; `handlers` override a phase's result.
// `reportsReadiness` makes it announce readiness itself, as the production runner does after its own pre-work.
function runners(handlers = {}, { reportsReadiness = false } = {}) {
  const phases = [];
  return {
    phases,
    createPhaseRunner: () => ({
      ...(reportsReadiness ? { reportsReadiness: true } : {}),
      async run(phase, context) {
        phases.push(phase);
        if (handlers[phase]) return handlers[phase](context);

        if (phase === "implementation")
          return { result: "implemented", head: context.currentHead };
        if (phase === "checks") return { result: "passed" };
        return { result: "approved", reviewedHead: context.currentHead };
      },
    }),
  };
}

// Dependencies for a run: the lazily built label transport is reported through `built`.
function dependencies({ tracker, phaseRunner = runners(), built = [] }) {
  return {
    createPhaseRunner: phaseRunner.createPhaseRunner,
    createActivityTracker: async (request) => {
      built.push(request);
      return {
        tracker,
        identity: { mode: "gh-fallback", login: "operator" },
      };
    },
    createWriters: async () => {
      throw new Error("a task-file run builds no report writers");
    },
  };
}

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

test("a manual task with input.sourceIssue saves its association before the label is added and removes it from the saved end", () =>
  withFixture(async (fixture) => {
    const seen = {};
    const tracker = fakeTracker({
      labels: ["bug"],
      observe: async (operation) => {
        if (operation !== "add" && operation !== "remove") return;
        const saved = await readJson(fixture.statePath());
        seen[operation] = [saved.status, saved.sourceAssociation];
      },
    });
    const built = [];
    const out = await runCli(fixture.args(), dependencies({ tracker, built }));
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.deepEqual(seen.add, ["running", { repo: "o/r", issue: 7 }]);
    assert.equal(seen.remove[0], "human-review");
    assert.deepEqual(tracker.labels, ["bug"]);
    // One transport serves the add and the removal.
    assert.deepEqual(built, [{ repo: "o/r", issue: 7 }]);
    const saved = await readJson(fixture.statePath());
    assert.equal(saved.activity.policy, "enabled");
    assert.equal(saved.activity.sync.status, "confirmed");
    // The lazily built transport's identity is recorded, as for report writers.
    assert.deepEqual(saved.writerIdentity, {
      mode: "gh-fallback",
      login: "operator",
    });
    assert.equal(JSON.parse(out.out[0]).activity.policy, "enabled");
  }));

test("a manual task without a source issue runs normally with a visible skip and builds no transport", () =>
  withFixture(
    async (fixture) => {
      const tracker = fakeTracker();
      const built = [];
      const out = await runCli(
        fixture.args(),
        dependencies({ tracker, built })
      );
      assert.equal(out.code, 0);
      assert.deepEqual(built, []);
      assert.deepEqual(tracker.calls, []);
      assert.match(out.err.join("\n"), /skipped \(missing-association/);
      const saved = await readJson(fixture.statePath());
      assert.equal(saved.sourceAssociation, undefined);
      assert.equal(saved.activity.skipReason, "missing-association");
    },
    { sourceIssue: null }
  ));

test("a runner that reports readiness is accepted once, when it announces the first turn, not at the start of the run", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const seen = [];
    const phaseRunner = runners(
      {
        async implementation(context) {
          seen.push(["before", operations(tracker)]);
          await context.readyForFirstTurn();
          await context.readyForFirstTurn();
          seen.push(["after", operations(tracker)]);
          return { result: "implemented", head: context.currentHead };
        },
        async checks(context) {
          await context.readyForFirstTurn();
          return { result: "passed" };
        },
      },
      { reportsReadiness: true }
    );
    const out = await runCli(
      fixture.args(),
      dependencies({ tracker, phaseRunner })
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.deepEqual(seen[0], ["before", []]);
    assert.deepEqual(seen[1], ["after", ["read", "add", "read"]]);
    assert.equal(operations(tracker).filter((x) => x === "add").length, 1);
    assert.equal(operations(tracker).filter((x) => x === "remove").length, 1);
    assert.deepEqual(tracker.labels, ["bug"]);
  }));

const ENGINE_PRE_WORK_FAILURES = [
  [
    "missing generated hooks",
    /npm run setup/u,
    {
      prepare: (fixture) =>
        git(fixture.source, "config", "core.hooksPath", ".husky/_"),
    },
  ],
  [
    "another repository-initialization failure",
    /repository-relative hooks/u,
    {
      prepare: (fixture) =>
        git(fixture.source, "config", "core.hooksPath", "/nonexistent-hooks"),
    },
  ],
  [
    "a sandbox probe or API-key preflight failure",
    /preflight rejected/u,
    {
      phaseRunner: () =>
        runners(
          {
            async implementation() {
              throw new Error("preflight rejected");
            },
          },
          { reportsReadiness: true }
        ),
    },
  ],
];

for (const [name, message, script] of ENGINE_PRE_WORK_FAILURES) {
  test(`${name} before the first turn adds and removes no label and still ends failed`, () =>
    withFixture(async (fixture) => {
      await script.prepare?.(fixture);
      const tracker = fakeTracker({ labels: ["bug"] });
      const out = await runCli(
        fixture.args(),
        dependencies({ tracker, phaseRunner: script.phaseRunner?.() })
      );
      assert.equal(out.code, 1, "the run fails");
      assert.deepEqual(tracker.calls, []);
      const saved = await readJson(fixture.statePath());
      assert.equal(saved.status, "failed");
      assert.match(saved.error, message);
      assert.equal(saved.activity, undefined);
    }));
}

test("a runner creation failure adds and removes no label", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const out = await runCli(fixture.args(), {
      ...dependencies({ tracker }),
      createPhaseRunner: async () => {
        throw new Error("runner unavailable");
      },
    });
    assert.match(out.thrown?.message ?? "", /runner unavailable/u);
    assert.deepEqual(tracker.calls, []);
  }));

test("the missing-hooks error names the fix and the source checkout", () =>
  withFixture(async (fixture) => {
    git(fixture.source, "config", "core.hooksPath", ".husky/_");
    await runCli(fixture.args(), dependencies({ tracker: fakeTracker() }));
    const saved = await readJson(fixture.statePath());
    assert.ok(
      saved.error.includes(`npm run setup\` in ${fixture.source}`),
      saved.error
    );
  }));

test("a legacy content pin is refused as an invalid source issue", () =>
  withFixture(
    async (fixture) => {
      const tracker = fakeTracker();
      const built = [];
      const out = await runCli(
        fixture.args(),
        dependencies({ tracker, built })
      );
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
    }
  ));

test("an invalid input.sourceIssue is refused before anything is saved or written", () =>
  withFixture(
    async (fixture) => {
      const tracker = fakeTracker();
      const out = await runCli(fixture.args(), dependencies({ tracker }));
      assert.match(String(out.thrown?.message), /sourceIssue/);
      assert.deepEqual(tracker.calls, []);
      await assert.rejects(readFile(fixture.statePath()), { code: "ENOENT" });
    },
    { sourceIssue: { repo: "not a repo", issue: 0 } }
  ));

test("--source-issue supplies the association for a task file and agrees or conflicts with input.sourceIssue", () =>
  withFixture(
    async (fixture) => {
      const tracker = fakeTracker();
      const out = await runCli(
        fixture.args("--source-issue", "9"),
        dependencies({ tracker })
      );
      assert.equal(out.code, 0, out.err.join("\n"));
      assert.deepEqual(
        (await readJson(fixture.statePath())).sourceAssociation,
        { repo: "o/r", issue: 9 }
      );
      assert.equal(operations(tracker).includes("add"), true);
      assert.equal(tracker.calls[0].issue, 9);
    },
    { sourceIssue: null }
  ));

test("a --source-issue that differs from input.sourceIssue, or is combined with --issue, is refused before any state exists", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const conflict = await runCli(
      fixture.args("--source-issue", "other/repo#9"),
      dependencies({ tracker })
    );
    assert.match(String(conflict.thrown?.message), /differs/);
    const direct = await runCli(
      ["run", "--issue", "7", "--source-issue", "7", "--repo", fixture.source],
      dependencies({ tracker })
    );
    assert.match(String(direct.thrown?.message), /--source-issue/);
    await assert.rejects(readFile(fixture.statePath()), { code: "ENOENT" });
    assert.deepEqual(tracker.calls, []);
  }));

test("an alternate state directory runs a manual task with a printed and saved skip and no transport", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const built = [];
    const out = await runCli(
      fixture.args("--state-dir", fixture.alternate),
      dependencies({ tracker, built })
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.deepEqual(built, []);
    assert.match(out.err.join("\n"), /skipped \(alternate-state-directory/);
    const saved = await readJson(fixture.statePath(fixture.alternate));
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 7 });
    assert.equal(saved.activity.skipReason, "alternate-state-directory");
  }));

test("the fixture runner keeps its isolation: the association is saved and no transport is built", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const built = [];
    const out = await runCli(
      ["run", "--task", fixture.taskPath, "--state-dir", fixture.alternate],
      dependencies({ tracker, built })
    );
    assert.notEqual(out.code, undefined);
    assert.deepEqual(built, []);
    const saved = await readJson(fixture.statePath(fixture.alternate));
    assert.equal(saved.activity.skipReason, "fixture");
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 7 });
  }));

const checksFailed = () =>
  runners({ checks: () => ({ result: "failed", findings: ["red"] }) });

test("--resume-checks of a checks-failed run starts a fresh correlated attempt that retains the earlier one", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const first = await runCli(
      fixture.args(),
      dependencies({ tracker, phaseRunner: checksFailed() })
    );
    assert.notEqual(first.code, 0);
    const before = await readJson(fixture.statePath());
    assert.equal(before.status, "checks-failed");
    assert.equal(before.activity.sync.status, "confirmed");
    assert.deepEqual(tracker.labels, ["bug"]);

    const seen = {};
    const resumedTracker = fakeTracker({
      labels: ["bug"],
      observe: async (operation) => {
        if (operation !== "add") return;
        const saved = await readJson(fixture.statePath());
        seen.add = {
          status: saved.status,
          attempt: saved.activity.attempt,
          sync: saved.activity.sync,
          history: saved.activityHistory?.length,
        };
      },
    });
    const out = await runCli(
      fixture.args("--resume-checks"),
      dependencies({ tracker: resumedTracker })
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    const after = await readJson(fixture.statePath());
    assert.notEqual(after.activity.attempt, before.activity.attempt);
    assert.equal(seen.add.status, "running");
    assert.equal(seen.add.attempt, after.activity.attempt);
    // The earlier attempt's end and latest sync evidence is history, never current.
    assert.equal(seen.add.sync?.status === "confirmed", false);
    assert.equal(seen.add.history, 1);
    assert.equal(after.activityHistory[0].attempt, before.activity.attempt);
    assert.equal(after.activityHistory[0].sync.status, "confirmed");
    assert.equal(after.activity.sync.status, "confirmed");
    assert.deepEqual(operations(resumedTracker), [
      "read",
      "add",
      "read",
      "read",
      "remove",
      "read",
    ]);
    assert.deepEqual(resumedTracker.labels, ["bug"]);
    assert.equal(LABEL, "agent:in-progress");
  }));

test("a resume that supplies a different source issue is refused before the retained work is reopened or changed", () =>
  withFixture(async (fixture) => {
    const first = await runCli(
      fixture.args(),
      dependencies({
        tracker: fakeTracker(),
        phaseRunner: checksFailed(),
      })
    );
    assert.notEqual(first.code, 0);
    const before = await readFile(fixture.statePath(), "utf8");
    // Same report configuration and execution configuration; only the source issue changes.
    await fixture.writeTask({ sourceIssue: { repo: "o/r", issue: 8 } });
    const tracker = fakeTracker();
    const phaseRunner = runners();
    const out = await runCli(
      fixture.args("--resume-checks"),
      dependencies({ tracker, phaseRunner })
    );
    // A refusal names the error and never reprints the saved execution's outcome as this attempt's result.
    assert.match(out.thrown?.message ?? "", /source issue o\/r#7.*o\/r#8/);
    assert.deepEqual(out.out, []);
    assert.deepEqual(phaseRunner.phases, []);
    assert.deepEqual(tracker.calls, []);
    assert.equal(await readFile(fixture.statePath(), "utf8"), before);
  }));

test("a resume that supplies no association inherits the saved one: the label is added for it and nothing is retargeted", () =>
  withFixture(async (fixture) => {
    const first = await runCli(
      fixture.args(),
      dependencies({
        tracker: fakeTracker(),
        phaseRunner: checksFailed(),
      })
    );
    assert.notEqual(first.code, 0);
    assert.deepEqual((await readJson(fixture.statePath())).sourceAssociation, {
      repo: "o/r",
      issue: 7,
    });

    // The resume's task file and flags name no association at all.
    const task = await readJson(fixture.taskPath);
    delete task.input.sourceIssue;
    await writeFile(fixture.taskPath, JSON.stringify(task));
    const tracker = fakeTracker();
    const built = [];
    const out = await runCli(
      fixture.args("--resume-checks"),
      dependencies({ tracker, built })
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.doesNotMatch(out.err.join("\n"), /skipped/);
    const saved = await readJson(fixture.statePath());
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 7 });
    assert.equal(saved.activity.policy, "enabled");
    assert.equal(saved.activity.skipReason, undefined);
    assert.equal(saved.activityHistory.length, 1);
    assert.equal(operations(tracker).includes("add"), true);
    assert.equal(operations(tracker).includes("remove"), true);
    // The transport is built for the saved association's repository and issue.
    assert.deepEqual(
      built.map(({ repo, issue }) => ({ repo, issue })),
      [{ repo: "o/r", issue: 7 }]
    );
  }));

test("a legacy record without an association takes a validated explicit one on resume, or a visible skip, never an inference", () =>
  withFixture(
    async (fixture) => {
      const first = await runCli(
        fixture.args(),
        dependencies({
          tracker: fakeTracker(),
          phaseRunner: checksFailed(),
        })
      );
      assert.notEqual(first.code, 0);
      assert.equal(
        (await readJson(fixture.statePath())).sourceAssociation,
        undefined
      );

      // Resume without any association: a visible skip, nothing retargeted.
      const skippedTracker = fakeTracker();
      const skipped = await runCli(
        fixture.args("--resume-checks"),
        dependencies({ tracker: skippedTracker, phaseRunner: checksFailed() })
      );
      assert.notEqual(skipped.code, 0);
      assert.deepEqual(skippedTracker.calls, []);
      assert.match(skipped.err.join("\n"), /skipped \(missing-association/);

      // Resume with an explicit association: saved before the add.
      const tracker = fakeTracker();
      const out = await runCli(
        fixture.args("--resume-checks", "--source-issue", "7"),
        dependencies({ tracker })
      );
      assert.equal(out.code, 0, out.err.join("\n"));
      const saved = await readJson(fixture.statePath());
      assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 7 });
      assert.equal(saved.activity.policy, "enabled");
      assert.equal(operations(tracker).includes("add"), true);
    },
    { sourceIssue: null }
  ));

test("status never creates an activity attempt or touches the transport", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const first = await runCli(fixture.args(), dependencies({ tracker }));
    assert.equal(first.code, 0);
    const before = await readFile(fixture.statePath(), "utf8");
    const callsBefore = tracker.calls.length;
    const status = await runCli(
      ["status", "--task-id", "manual-one", "--state-dir", fixture.canonical],
      dependencies({ tracker })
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
      }
    );
    await mkdir(fixture.canonical);
    await symlink(fixture.canonical, join(fixture.root, "canonical-link"));
    const tracker = fakeTracker();
    const out = await runCli(
      fixture.args("--state-dir", join(fixture.root, "canonical-link")),
      dependencies({ tracker })
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    const saved = await readJson(fixture.statePath());
    assert.equal(saved.activity.policy, "enabled");
    assert.equal(operations(tracker).includes("add"), true);
  }));

test("a resume in an alternate directory works with a visible skip, its own lease and no transport", () =>
  withFixture(async (fixture) => {
    const alternate = ["--state-dir", fixture.alternate];
    const first = await runCli(
      fixture.args(...alternate),
      dependencies({
        tracker: fakeTracker(),
        phaseRunner: checksFailed(),
      })
    );
    assert.notEqual(first.code, 0);
    const built = [];
    const tracker = fakeTracker();
    const out = await runCli(
      fixture.args("--resume-checks", ...alternate),
      dependencies({ tracker, built })
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.deepEqual(built, []);
    assert.deepEqual(tracker.calls, []);
    const saved = await readJson(fixture.statePath(fixture.alternate));
    assert.equal(saved.activity.skipReason, "alternate-state-directory");
    assert.equal(saved.activityHistory.length, 1);
    assert.equal(saved.status, "human-review");
  }));

test("a supported resume is still refused when a different canonical execution is unresolved, before anything is reopened", () =>
  withFixture(async (fixture) => {
    const first = await runCli(
      fixture.args(),
      dependencies({
        tracker: fakeTracker(),
        phaseRunner: checksFailed(),
      })
    );
    assert.notEqual(first.code, 0);
    // A different execution that arose after the first one ended and never resolved.
    await writeFile(
      join(fixture.canonical, "other-task.json"),
      JSON.stringify({ taskId: "other-task", status: "running" })
    );
    const before = await readFile(fixture.statePath(), "utf8");
    const tracker = fakeTracker();
    const phaseRunner = runners();
    const out = await runCli(
      fixture.args("--resume-checks"),
      dependencies({ tracker, phaseRunner })
    );
    assert.match(
      out.thrown?.message ?? "",
      /Managed activity refused: other-task\.json/
    );
    assert.deepEqual(out.out, []);
    assert.deepEqual(phaseRunner.phases, []);
    assert.deepEqual(tracker.calls, []);
    assert.equal(await readFile(fixture.statePath(), "utf8"), before);
  }));

// Ancillary failures never change what an entry path does: each run is compared with its control.
const failures = {
  "transport construction": (tracker) => ({
    ...dependencies({ tracker }),
    createActivityTracker: async () => {
      throw new Error("no credential");
    },
  }),
  "label observation": () =>
    dependencies({
      tracker: fakeTracker({
        hooks: {
          read: async () => {
            throw new Error("transport down");
          },
        },
      }),
    }),
  "label mutation": () =>
    dependencies({
      tracker: fakeTracker({
        hooks: {
          add: async () => {
            throw new Error("write refused");
          },
          remove: async () => {
            throw new Error("write refused");
          },
        },
      }),
    }),
};

for (const [name, build] of Object.entries(failures)) {
  test(`${name} failure leaves a manual run and its resume equal to the control`, () =>
    withFixture(async (fixture) => {
      const summary = async (extra, deps) => {
        const out = await runCli(fixture.args(...extra), deps);
        const saved = await readJson(fixture.statePath());
        // The writer identity is itself ancillary here: it exists only when the transport was built.
        const { writerIdentity: _identity, ...outcome } = outcomeOf(saved);
        return {
          code: out.code,
          outcome,
          warned: /Activity label/.test(out.err.join("\n")),
        };
      };
      const control = {
        first: await summary([], {
          ...dependencies({ tracker: fakeTracker() }),
          createPhaseRunner: checksFailed().createPhaseRunner,
        }),
        resumed: await summary(
          ["--resume-checks"],
          dependencies({ tracker: fakeTracker() })
        ),
      };
      await rm(fixture.canonical, { recursive: true });
      const failing = {
        first: await summary([], {
          ...build(fakeTracker()),
          createPhaseRunner: checksFailed().createPhaseRunner,
        }),
        resumed: await summary(["--resume-checks"], build(fakeTracker())),
      };
      for (const step of ["first", "resumed"]) {
        assert.equal(failing[step].code, control[step].code);
        assert.deepEqual(failing[step].outcome, control[step].outcome);
        assert.equal(failing[step].warned, true);
      }
      assert.equal(control.first.warned, false);
    }));
}
