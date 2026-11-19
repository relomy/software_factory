// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { classifyRecovery, runTask } from "./engine.mjs";

const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
const task = {
  id: "independent-task",
  title: "Independent request",
  request: "Implement the described behavior.",
  input: {},
};
const editedHead = "4".repeat(40);

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function withEnvironment(body) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-run-repo-"));
  const source = await mkdtemp(join(tmpdir(), "factory-run-repo-source-"));
  try {
    git(source, "init", "-q", "-b", "main");
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    await writeFile(join(source, "file.txt"), "one\n");
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "one");
    const startingCommit = git(source, "rev-parse", "main");
    const metadata = {
      version: 1,
      repositoryPath: "/run/repository",
      sourcePath: source,
      startingCommit,
      currentHead: startingCommit,
      taskRef: "refs/heads/factory/independent-task",
      status: "initialized",
    };
    await body({ stateDirectory, source, startingCommit, metadata });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
}

const read = async (stateDirectory) =>
  JSON.parse(await readFile(join(stateDirectory, `${task.id}.json`), "utf8"));

test("a new run initializes its repository once, before any phase, and every phase runs in it", () =>
  withEnvironment(
    async ({ stateDirectory, source, startingCommit, metadata }) => {
      const events = [];
      const roots = [];
      const gateRanges = [];
      const state = await runTask(
        task,
        {
          async run(phase, context) {
            events.push(phase);
            roots.push(context.runRepository.repositoryPath);
            if (phase === "implementation") {
              await context.recordTaskWorkspace("/run/repository/workspace");
              return { result: "implemented", head: editedHead };
            }
            if (phase === "checks") return { result: "passed" };
            return { result: "approved", reviewedHead: context.currentHead };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          startFromMain: { repositoryPath: source },
          async initializeRunRepository(request) {
            events.push("initialize");
            assert.equal(request.startingCommit, startingCommit);
            await request.record({ ...metadata, status: "initializing" });
            assert.equal(
              (await read(stateDirectory)).runRepository.status,
              "initializing"
            );
            await request.record(metadata);
            return metadata;
          },
          async hookGate(range) {
            gateRanges.push(range);
            return { detected: false, evidence: [] };
          },
        }
      );

      assert.deepEqual(events, [
        "initialize",
        "implementation",
        "checks",
        "review",
      ]);
      assert.deepEqual(roots, Array(3).fill("/run/repository"));
      assert.equal(state.runRepository.status, "initialized");
      assert.equal(
        state.runRepository.taskWorkspace,
        "/run/repository/workspace"
      );
      // The recorded head follows the run's head so a saved run reopens at what the phases produced.
      assert.equal(state.runRepository.currentHead, editedHead);
      assert.deepEqual(gateRanges, [
        {
          base: startingCommit,
          head: editedHead,
          repositoryPath: "/run/repository",
        },
      ]);
      assert.deepEqual(
        (await read(stateDirectory)).runRepository,
        state.runRepository
      );
    }
  ));

test("a failed initialization ends the run with its storage recorded and never starts a phase", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    const phases = [];
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase) {
            phases.push(phase);
            return { result: "approved" };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          startFromMain: { repositoryPath: source },
          async initializeRunRepository({ record }) {
            await record({ ...metadata, status: "initializing" });
            throw new Error("Independent run hooks cannot be reproduced");
          },
        }
      ),
      /cannot be reproduced/u
    );

    assert.deepEqual(phases, []);
    const saved = await read(stateDirectory);
    assert.equal(saved.status, "failed");
    assert.match(saved.error, /cannot be reproduced/u);
    assert.equal(saved.runRepository.repositoryPath, "/run/repository");
    assert.equal(saved.runRepository.status, "initializing");
  }));

test("a phase failure keeps the recorded run repository and its head", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase) {
            if (phase === "implementation")
              return { result: "implemented", head: editedHead };
            throw new Error("sandbox check blew up");
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          startFromMain: { repositoryPath: source },
          async initializeRunRepository({ record }) {
            await record(metadata);
            return metadata;
          },
        }
      ),
      /blew up/u
    );
    const saved = await read(stateDirectory);
    assert.equal(saved.status, "failed");
    assert.equal(saved.runRepository.currentHead, editedHead);
    assert.equal(saved.runRepository.status, "initialized");
  }));

// A run that reached checks-failed in its independent repository, and the options that resume it.
async function savedFailedRun({ stateDirectory, source, metadata }) {
  const runOptions = {
    coordinatorIdentity,
    startFromMain: { repositoryPath: source },
    async initializeRunRepository({ record }) {
      await record(metadata);
      return metadata;
    },
  };
  const aborted = new AbortController();
  const state = await runTask(
    task,
    {
      async run(phase, context) {
        if (phase === "implementation") {
          await context.recordTaskWorkspace("/run/repository/workspace");
          return { result: "implemented", head: editedHead };
        }
        aborted.abort();
        return { result: "failed", findings: ["lint"] };
      },
    },
    stateDirectory,
    { ...runOptions, signal: aborted.signal }
  );
  assert.equal(state.status, "checks-failed");
  return join(stateDirectory, `${task.id}.json`);
}

test("a saved independent run is recovered by reopening its recorded repository and resumes at the exact head without a model phase", () =>
  withEnvironment(
    async ({ stateDirectory, source, startingCommit, metadata }) => {
      await savedFailedRun({ stateDirectory, source, metadata });
      const reopened = [];
      const calls = [];
      const roots = [];
      const state = await runTask(
        { ...task, input: { head: startingCommit } },
        {
          async run(phase, context) {
            calls.push(phase);
            roots.push(context.runRepository.repositoryPath);
            assert.equal(context.currentHead, editedHead);
            if (phase === "checks") return { result: "passed" };
            return { result: "approved", reviewedHead: context.currentHead };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          resumeChecks: true,
          reopenRunRepository(saved) {
            reopened.push(saved);
            return saved;
          },
          async hookGate(range) {
            assert.equal(range.repositoryPath, "/run/repository");
            return { detected: false, evidence: [] };
          },
        }
      );

      assert.equal(reopened.length, 1);
      assert.equal(reopened[0].currentHead, editedHead);
      assert.equal(reopened[0].taskWorkspace, "/run/repository/workspace");
      assert.deepEqual(calls, ["checks", "review"]);
      assert.deepEqual(roots, ["/run/repository", "/run/repository"]);
      assert.equal(state.runRepository.currentHead, editedHead);
      assert.ok(
        state.events.some(
          (event) => event.type === "resume" && event.operation === "checks"
        )
      );
    }
  ));

test("recovery that cannot reopen the recorded repository fails actionably and leaves the saved run untouched", () =>
  withEnvironment(
    async ({ stateDirectory, source, startingCommit, metadata }) => {
      const path = await savedFailedRun({ stateDirectory, source, metadata });
      const before = await readFile(path, "utf8");
      const resume = (extra) =>
        runTask(
          { ...task, input: { head: startingCommit } },
          {
            run: async () => assert.fail("no phase may run"),
          },
          stateDirectory,
          { coordinatorIdentity, resumeChecks: true, ...extra }
        );

      // No reopen capability: the source checkout is never a fallback.
      await assert.rejects(
        resume({}),
        /no run repository reopen capability.*\/run\/repository.*retained untouched/su
      );
      assert.equal(await readFile(path, "utf8"), before);

      await assert.rejects(
        resume({
          reopenRunRepository() {
            throw new Error(
              "Run repository validation failed at /run/repository: recorded workspace head differs; storage retained"
            );
          },
        }),
        /workspace head differs; storage retained/u
      );
      assert.equal(await readFile(path, "utf8"), before);

      // The saved run's own record is internally inconsistent: refuse rather than choose a head.
      const inconsistent = JSON.parse(before);
      inconsistent.runRepository.currentHead = startingCommit;
      await writeFile(path, JSON.stringify(inconsistent));
      await assert.rejects(
        resume({ reopenRunRepository: (saved) => saved }),
        /records head .* but the run's head is/u
      );
      assert.equal(await readFile(path, "utf8"), JSON.stringify(inconsistent));
    }
  ));

test("an interrupted initialization or a non-resumable independent run is refused with its storage named and retained", () =>
  withEnvironment(
    async ({ stateDirectory, source, startingCommit, metadata }) => {
      const path = join(stateDirectory, `${task.id}.json`);
      await assert.rejects(
        runTask(
          task,
          { run: async () => ({ result: "approved" }) },
          stateDirectory,
          {
            coordinatorIdentity,
            startFromMain: { repositoryPath: source },
            async initializeRunRepository({ record }) {
              await record({ ...metadata, status: "initializing" });
              throw new Error("killed");
            },
          }
        ),
        /killed/u
      );
      const before = await readFile(path, "utf8");
      const resumeTask = { ...task, input: { head: startingCommit } };
      for (const extra of [{ resumeChecks: true }])
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await assert.rejects(
          runTask(
            resumeTask,
            { run: async () => assert.fail("no phase may run") },
            stateDirectory,
            {
              coordinatorIdentity,
              ...extra,
              reopenRunRepository: (saved) => saved,
            }
          ),
          /run repository at \/run\/repository .*retained untouched/su
        );
      assert.equal(await readFile(path, "utf8"), before);
    }
  ));

// The saved run of savedFailedRun, rewritten as the interrupted shape under test.
async function interruptedRun(environment, edit = () => {}) {
  const path = await savedFailedRun(environment);
  const saved = JSON.parse(await readFile(path, "utf8"));
  saved.status = "running";
  saved.currentPhase = "review";
  delete saved.finishedAt;
  edit(saved);
  await writeFile(path, JSON.stringify(saved));
  return { path, saved };
}

const resumeInterrupted = (environment, runner, extra) =>
  runTask(
    { ...task, input: { head: environment.startingCommit } },
    runner,
    environment.stateDirectory,
    { coordinatorIdentity, resumeChecks: true, ...extra }
  );

test("a run left running after its implementation result is recovered at checks, adopting a commit the state never recorded", () =>
  withEnvironment(async (environment) => {
    const { saved } = await interruptedRun(environment);
    const newerHead = "5".repeat(40);
    const calls = [];
    const state = await resumeInterrupted(
      environment,
      {
        async run(phase, context) {
          calls.push([phase, context.currentHead]);
          if (phase === "checks") return { result: "passed" };
          return { result: "approved", reviewedHead: context.currentHead };
        },
      },
      {
        // The recorded repository's task ref is ahead of the saved head: the commit predates the state save.
        reopenRunRepository: (metadata) => ({
          ...metadata,
          currentHead: newerHead,
        }),
        hookGate: async () => ({ detected: false, evidence: [] }),
      }
    );
    assert.deepEqual(calls, [
      ["checks", newerHead],
      ["review", newerHead],
    ]);
    assert.equal(state.runRepository.currentHead, newerHead);
    const reconciled = state.events.find(
      (event) => event.type === "head-reconciled"
    );
    assert.deepEqual(
      [reconciled.from, reconciled.to],
      [saved.currentHead, newerHead]
    );
    assert.ok(
      state.events.some(
        (event) =>
          event.type === "interrupted-run-recovered" &&
          event.priorStatus === "running"
      )
    );
  }));

test("a run that failed in a later phase resumes at checks at its saved head without implementation", () =>
  withEnvironment(async (environment) => {
    await interruptedRun(environment, (saved) => {
      saved.status = "failed";
      saved.failedPhase = "review";
      saved.error = "review blew up";
    });
    const calls = [];
    const state = await resumeInterrupted(
      environment,
      {
        async run(phase, context) {
          calls.push(phase);
          if (phase === "checks") return { result: "passed" };
          return { result: "approved", reviewedHead: context.currentHead };
        },
      },
      {
        reopenRunRepository: (metadata) => metadata,
        hookGate: async () => ({ detected: false, evidence: [] }),
      }
    );
    assert.deepEqual(calls, ["checks", "review"]);
    assert.equal(state.failedPhase, undefined);
    assert.equal(state.currentHead, editedHead);
  }));

test("interrupted runs that cannot be recovered without guessing are refused and left untouched", () =>
  withEnvironment(async (environment) => {
    const cases = [
      [
        "the implementation result was never recorded",
        (saved) => delete saved.implementationReport,
        (metadata) => metadata,
      ],
      [
        "an unexpected source-git change ended the run",
        (saved) => {
          saved.status = "failed";
          saved.sourceGitDiff = { path: "/evidence", lines: 5 };
        },
        (metadata) => metadata,
      ],
      [
        "its initialization did not complete",
        (saved) => (saved.runRepository.status = "initializing"),
        (metadata) => metadata,
      ],
      [
        "the implementation result was never recorded",
        (saved) => {
          saved.status = "failed";
          delete saved.implementationReport;
        },
        (metadata) => metadata,
      ],
      [
        "an unexpected source-git change ended the run",
        (saved) => (saved.sourceGitDiff = { path: "/evidence", lines: 5 }),
        (metadata) => metadata,
      ],
      [
        "its initialization did not complete",
        (saved) => {
          saved.status = "failed";
          saved.runRepository.status = "initializing";
        },
        (metadata) => metadata,
      ],
      [
        // Precedence: initialization is reported before a missing result, and a missing result before a source change.
        "its initialization did not complete",
        (saved) => {
          saved.runRepository.status = "initializing";
          delete saved.implementationReport;
          saved.sourceGitDiff = { path: "/evidence", lines: 5 };
        },
        (metadata) => metadata,
      ],
      [
        "the implementation result was never recorded",
        (saved) => {
          delete saved.implementationReport;
          saved.sourceGitDiff = { path: "/evidence", lines: 5 };
        },
        (metadata) => metadata,
      ],
      [
        "an interrupted run whose implementation result is recorded",
        (saved) => (saved.status = "approved"),
        (metadata) => metadata,
      ],
      [
        "is at .* but the run's head is",
        (saved) => {
          saved.status = "checks-failed";
        },
        (metadata) => ({ ...metadata, currentHead: "5".repeat(40) }),
      ],
      [
        "does not descend",
        () => {},
        () => {
          throw new Error(
            "Run repository validation failed at /run/repository: task head X does not descend from the recorded head Y; storage retained"
          );
        },
      ],
    ];
    for (const [message, edit, reopen] of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const { path } = await interruptedRun(environment, edit);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const before = await readFile(path, "utf8");
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        resumeInterrupted(
          environment,
          { run: async () => assert.fail("no phase may run") },
          { reopenRunRepository: reopen }
        ),
        new RegExp(message, "u")
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      assert.equal(await readFile(path, "utf8"), before);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await rm(path);
    }
  }));

test("classifyRecovery names every saved-run recovery classification", () => {
  const initialization = "its initialization did not complete";
  const noResult =
    "the implementation result was never recorded (any work stays in the repository)";
  const sourceChange = "an unexpected source-git change ended the run";
  const diff = { path: "/evidence", lines: 5 };
  const saved = (status, repository, extra = {}) => ({
    status,
    runRepository: repository && { status: repository },
    ...extra,
  });
  const report = { implementationReport: { result: "done" } };
  const cases = [
    ["running, complete", saved("running", "initialized", report), true],
    ["failed, complete", saved("failed", "initialized", report), true],
    [
      "running, initializing",
      saved("running", "initializing", report),
      false,
      initialization,
    ],
    [
      "failed, initializing",
      saved("failed", "initializing", report),
      false,
      initialization,
    ],
    ["running, no result", saved("running", "initialized"), false, noResult],
    ["failed, no result", saved("failed", "initialized"), false, noResult],
    [
      "failed, source change",
      saved("failed", "initialized", { ...report, sourceGitDiff: diff }),
      false,
      sourceChange,
    ],
    [
      "running, source change",
      saved("running", "initialized", { ...report, sourceGitDiff: diff }),
      false,
      sourceChange,
    ],
    [
      "initializing outranks no result and source change",
      saved("running", "initializing", { sourceGitDiff: diff }),
      false,
      initialization,
    ],
    [
      "no result outranks source change",
      saved("running", "initialized", { sourceGitDiff: diff }),
      false,
      noResult,
    ],
    ["checks-failed is not mid-run", saved("checks-failed", "initialized")],
    ["approved is not mid-run", saved("approved", "initialized", report)],
    ["legacy running run", saved("running", undefined, report)],
    ["legacy failed run", saved("failed", undefined, report)],
  ];
  for (const [name, state, interrupted = false, unrecoverable] of cases)
    assert.deepEqual(
      classifyRecovery(state),
      { interrupted, unrecoverable },
      name
    );
});

test("a checks-failed independent run resumes without an implementation result and records no interruption", () =>
  withEnvironment(async (environment) => {
    await interruptedRun(environment, (saved) => {
      saved.status = "checks-failed";
      delete saved.implementationReport;
      saved.runRepository.status = "initialized";
    });
    const state = await resumeInterrupted(
      environment,
      {
        async run(phase, context) {
          if (phase === "checks") return { result: "passed" };
          return { result: "approved", reviewedHead: context.currentHead };
        },
      },
      {
        reopenRunRepository: (metadata) => metadata,
        hookGate: async () => ({ detected: false, evidence: [] }),
      }
    );
    assert.equal(
      state.events.some((event) => event.type === "interrupted-run-recovered"),
      false
    );
    assert.ok(state.events.some((event) => event.type === "resume"));
  }));

test("a legacy run left running is still not resumable", () =>
  withEnvironment(async (environment) => {
    const path = await savedFailedRun(environment);
    const saved = JSON.parse(await readFile(path, "utf8"));
    delete saved.runRepository;
    saved.status = "running";
    await writeFile(path, JSON.stringify(saved));
    const before = await readFile(path, "utf8");
    await assert.rejects(
      resumeInterrupted(
        environment,
        { run: async () => assert.fail("no phase may run") },
        { reopenRunRepository: (metadata) => metadata }
      ),
      /requires the matching task identity and a saved checks-failed state/u
    );
    assert.equal(await readFile(path, "utf8"), before);
  }));

test("the head being published is recorded durably before the push", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    let recorded;
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase, context) {
            if (phase === "implementation")
              return {
                result: "implemented",
                head: editedHead,
                prTitle: "feat: update behavior",
                prBody:
                  "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
              };
            return { result: "passed", reviewedHead: context.currentHead };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          startFromMain: { repositoryPath: source },
          async initializeRunRepository({ record }) {
            await record(metadata);
            return metadata;
          },
          publication: {
            git: {
              remoteBranchSha: async () => null,
              async publishBranch() {
                recorded = (await read(stateDirectory)).events.filter(
                  (event) => event.type === "publication-started"
                );
                throw new Error("push interrupted");
              },
            },
            tracker: {},
          },
        }
      ),
      /push interrupted/u
    );
    assert.deepEqual(
      recorded.map((event) => event.commit),
      [editedHead]
    );

    const saved = await read(stateDirectory);
    const phases = [];
    const recovery = {
      coordinatorIdentity,
      resumePublication: true,
      reopenRunRepository: (repository) => repository,
      activity: {
        source: { repo: "owner/repo", issue: 42 },
        skipReason: "fixture",
      },
      publication: {
        git: { remoteBranchSha: async () => editedHead },
        tracker: {
          findPullRequest: async () => ({
            number: 7,
            draft: true,
            state: "open",
          }),
        },
      },
    };
    saved.sourceAssociation = recovery.activity.source;
    await writeFile(
      join(stateDirectory, `${task.id}.json`),
      JSON.stringify(saved)
    );
    const runner = {
      async run(phase, context) {
        phases.push(phase);
        assert.equal(context.currentHead, editedHead);
        return { result: "passed" };
      },
    };
    const resumed = await runTask(
      { ...task, input: { head: saved.startingCommit } },
      runner,
      stateDirectory,
      recovery
    );
    assert.deepEqual(phases, ["checks"]);
    assert.equal(resumed.publication.commit, editedHead);
    assert.equal(resumed.publication.pullRequest.number, 7);
  }));

test("report recovery verifies the final reviewed commit without writing to the branch or PR", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    const finalHead = "5".repeat(40);
    let remoteHead;
    const pr = { number: 7, draft: true, state: "open" };
    let recovering = false;
    let reportBody;
    const options = {
      coordinatorIdentity,
      activity: {
        source: { repo: "owner/repo", issue: 42 },
        skipReason: "fixture",
      },
      publication: {
        git: {
          remoteBranchSha: async () => remoteHead,
          async publishBranch({ commit }) {
            assert.equal(recovering, false);
            remoteHead = commit;
          },
        },
        tracker: {
          findPullRequest: async () => ({
            ...pr,
            head: remoteHead,
            baseBranch: "main",
            crossRepository: false,
          }),
          async updatePullRequest() {
            assert.equal(recovering, false);
          },
          async postReviewComment() {
            assert.equal(recovering, false);
            return { id: 1 };
          },
          async markReady() {
            assert.equal(recovering, false);
            pr.draft = false;
            return { ...pr };
          },
        },
      },
      report: {
        issue: 42,
        reporter: {
          async publish({ body }) {
            if (!recovering) throw new Error("outcome report failed");
            reportBody = body;
            return { status: "published" };
          },
        },
      },
    };
    const prText = {
      prTitle: "feat: update behavior",
      prBody:
        "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
    };
    const original = await runTask(
      task,
      {
        async run(phase) {
          if (phase === "implementation")
            return { result: "implemented", head: editedHead, ...prText };
          if (phase === "review")
            return {
              result: "reviewed",
              reviewedHead: editedHead,
              head: finalHead,
              ...prText,
            };
          return { result: "passed" };
        },
      },
      stateDirectory,
      {
        ...options,
        startFromMain: { repositoryPath: source },
        initializeRunRepository: ({ record }) => record(metadata),
      }
    );
    assert.equal(original.status, "human-review");
    assert.equal(original.report.status, "failed");
    assert.equal(original.publication.commit, finalHead);
    assert.equal(
      original.events.find(({ type }) => type === "publication-started").commit,
      editedHead
    );

    recovering = true;
    const resume = () =>
      runTask(
        { ...task, input: { head: original.startingCommit } },
        {
          async run(phase, context) {
            assert.equal(phase, "checks");
            assert.equal(context.currentHead, finalHead);
            return { result: "passed" };
          },
        },
        stateDirectory,
        {
          ...options,
          resumePublication: true,
          reopenRunRepository: (repository) => repository,
        }
      );
    remoteHead = editedHead;
    await assert.rejects(
      resume(),
      /remote publication branch points to a different commit/u
    );
    assert.doesNotMatch(reportBody, /different commit/u);
    remoteHead = finalHead;
    const recovered = await resume();
    assert.deepEqual(recovered.publication, original.publication);
    assert.deepEqual(recovered.review, original.review);
    assert.equal(recovered.status, "human-review");
    assert.equal(recovered.report.status, "published");
    assert.match(reportBody, new RegExp(finalHead, "u"));
  }));
