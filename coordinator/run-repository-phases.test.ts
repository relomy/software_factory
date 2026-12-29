// Every execution phase of a new run executes in the run's independent repository: deterministic runner wiring over
// real temporary Git repositories and fixture sandboxes (no Seatbelt, no model).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  cleanSandbox,
  runRepositoryFor,
  sourceRunner,
  withFixture,
  type ProviderOptions,
  type WorktreeOptions,
} from "./run-repository-phases-fixture.ts";
import { noModelTurnScripted } from "./sandcastle-runner-fakes.ts";
import { fields } from "./shape-parsers.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("checks, baselines and guards root in the run repository and grant the original source nothing", () =>
  withFixture(async (fixture) => {
    const metadata = await runRepositoryFor(fixture);
    const sourceBefore = git(fixture.source, "for-each-ref");
    const worktrees: WorktreeOptions[] = [];
    const providers: ProviderOptions[] = [];
    const closes: string[] = [];
    const recorded: Array<string | undefined> = [];
    const runner = sourceRunner(fixture, {
      worktrees,
      providers,
      sandbox: cleanSandbox(fixture.head),
      closes,
    });
    const context = {
      runRepository: metadata,
      recordTaskWorkspace: (path: string | undefined) => recorded.push(path),
      currentHead: fixture.head,
      head: fixture.head,
      checkAttempt: 1,
    };

    const checks = await runner.run("checks", context);
    assert.equal(fields(checks, "checks result").result, "passed");
    const baseline = await runner.run("checks", {
      ...context,
      baseline: true,
    });
    assert.equal(fields(baseline, "baseline result").result, "passed");
    await runner.close();

    // The task worktree and the baseline worktree both come from the run repository.
    assert.deepEqual(
      worktrees.map((worktree) => worktree.cwd),
      [metadata.repositoryPath, metadata.repositoryPath],
    );
    assert.deepEqual(recorded, [join(fixture.root, "worktree-1")]);
    // The source repository is never a root, mount or guard location; the run repository's refs are guarded.
    const grants = providers.flatMap((options) =>
      options.mounts.map((mount) => mount.hostPath),
    );
    assert.ok(grants.length > 0);
    for (const hostPath of grants)
      assert.ok(
        !hostPath.startsWith(`${fixture.source}/`) &&
          hostPath !== fixture.source,
        `unexpected source mount ${hostPath}`,
      );
    assert.ok(
      grants.some((hostPath) =>
        hostPath.startsWith(join(metadata.repositoryPath, ".git")),
      ),
      "guard mounts are in the run repository",
    );
    assert.equal(
      (await runner.sourceGitGuard()) && runner.sourceRepositoryPath,
      metadata.repositoryPath,
    );
    // The retained task worktree is not closed away; only the throwaway baseline one is.
    assert.deepEqual(closes, [join(fixture.root, "worktree-2")]);
    assert.equal(git(fixture.source, "for-each-ref"), sourceBefore);
    assert.equal(git(fixture.source, "worktree", "list").split("\n").length, 1);
  }));

test("a setup or open failure keeps the run repository and its worktree, never reaching the source", () =>
  withFixture(async (fixture) => {
    const metadata = await runRepositoryFor(fixture);
    const sourceRefs = git(fixture.source, "for-each-ref");
    const worktrees: WorktreeOptions[] = [];
    const closes: string[] = [];
    const recorded: Array<string | undefined> = [];
    const runner = sourceRunner(fixture, {
      worktrees,
      providers: [],
      sandbox: {
        worktreePath: "/fake/worktree",
        run: noModelTurnScripted,
        async exec() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        async close() {},
      },
      closes,
    });
    // The fixture sandbox cannot report the starting head, so opening stops after the worktree exists.
    await assert.rejects(
      runner.run("checks", {
        runRepository: metadata,
        recordTaskWorkspace: (path: string | undefined) => recorded.push(path),
        currentHead: fixture.head,
        checkAttempt: 1,
      }),
      /started at/,
    );
    assert.equal(worktrees[0]?.cwd, metadata.repositoryPath);
    assert.equal(recorded.length, 1);
    assert.deepEqual(closes, [], "the run's worktree is retained");
    assert.equal(
      git(metadata.repositoryPath, "rev-parse", metadata.taskRef),
      fixture.head,
    );
    assert.equal(git(fixture.source, "for-each-ref"), sourceRefs);
  }));

test("a runner already open without a run repository refuses to continue in one", () =>
  withFixture(async (fixture) => {
    const metadata = await runRepositoryFor(fixture);
    const runner = sourceRunner(fixture, {
      worktrees: [],
      providers: [],
      sandbox: cleanSandbox(fixture.head),
      closes: [],
    });
    await runner.open(undefined, fixture.head);
    await assert.rejects(
      runner.run("checks", {
        runRepository: metadata,
        currentHead: fixture.head,
        checkAttempt: 1,
      }),
      /not rooted in run repository/,
    );
    assert.equal(runner.sourceRepositoryPath, fixture.source);
  }));

test("a later phase selects the uv from the run's starting commit, not the head it continues from", () =>
  withFixture(async (fixture) => {
    await writeFile(
      join(fixture.source, "uv.toml"),
      'required-version = "==0.13.17"\n',
    );
    git(fixture.source, "add", "uv.toml");
    git(fixture.source, "commit", "-q", "-m", "pin uv");
    const started = {
      ...fixture,
      head: git(fixture.source, "rev-parse", "main"),
    };
    const metadata = await runRepositoryFor(started);
    // The run's own commit changes the pin.
    await writeFile(
      join(metadata.repositoryPath, "uv.toml"),
      'required-version = "==0.99.0"\n',
    );
    git(metadata.repositoryPath, "add", "uv.toml");
    git(metadata.repositoryPath, "commit", "-q", "-m", "model edits the pin");
    const later = git(metadata.repositoryPath, "rev-parse", "HEAD");
    git(metadata.repositoryPath, "update-ref", metadata.taskRef, later);
    const pins: (string | undefined)[] = [];
    const runner = sourceRunner(
      started,
      {
        worktrees: [],
        providers: [],
        sandbox: cleanSandbox(later),
        closes: [],
      },
      {
        selectUv: async ({ show }) => {
          pins.push(show("uv.toml"));
          return { provisioned: false };
        },
      },
    );
    const continued = { ...metadata, currentHead: later };
    runner.adoptRunRepository({
      runRepository: continued,
      recordTaskWorkspace: () => {},
    });
    await runner.open(undefined, later);
    assert.deepEqual(pins, ['required-version = "==0.13.17"\n']);
  }));
