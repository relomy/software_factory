// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import {
  editedHead,
  interruptedRun,
  resumeInterrupted,
  savedFailedRun,
  withEnvironment,
} from "./engine-run-repository-fixtures.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";

interface HeadContext {
  currentHead: string;
}

// A reopened run repository: the saved record at `head`.
const reopenAt = (saved: unknown, head: unknown) => {
  assert.ok(isRecord(saved));
  assert.ok(typeof head === "string");
  return { ...saved, currentHead: head };
};

// A reopened run repository at the head its saved record names.
const reopenSaved = (saved: unknown) =>
  reopenAt(saved, isRecord(saved) ? saved.currentHead : undefined);

// The saved run's `runRepository` record.
const repositoryOf = (saved: Record<string, unknown>) => {
  assert.ok(isRecord(saved.runRepository));
  return saved.runRepository;
};

test("a run left running after its implementation result is recovered at checks, adopting a commit the state never recorded", () =>
  withEnvironment(async (environment) => {
    const { saved } = await interruptedRun(environment);
    const newerHead = "5".repeat(40);
    const calls: unknown[] = [];
    const state = await resumeInterrupted(
      environment,
      {
        async run(phase: string, context: HeadContext) {
          calls.push([phase, context.currentHead]);
          if (phase === "checks") return { result: "passed" };
          return { result: "reviewed", reviewedHead: context.currentHead };
        },
      },
      {
        // The recorded repository's task ref is ahead of the saved head: the commit predates the state save.
        reopenRunRepository: (metadata) => reopenAt(metadata, newerHead),
        hookGate: async () => ({
          detected: false,
          evidence: [],
          hookChanges: [],
        }),
      },
    );
    assert.deepEqual(calls, [
      ["checks", newerHead],
      ["review", newerHead],
    ]);
    assert.equal(state.runRepository?.currentHead, newerHead);
    const reconciled = state.events.find(
      (event) => event.type === "head-reconciled",
    );
    assert.ok(reconciled);
    assert.deepEqual(
      [reconciled.from, reconciled.to],
      [saved.currentHead, newerHead],
    );
    assert.ok(
      state.events.some(
        (event) =>
          event.type === "interrupted-run-recovered" &&
          event.priorStatus === "running",
      ),
    );
  }));

test("a run that failed in a later phase resumes at checks at its saved head without implementation", () =>
  withEnvironment(async (environment) => {
    await interruptedRun(environment, (saved) => {
      saved.status = "failed";
      saved.failedPhase = "review";
      saved.error = "review blew up";
    });
    const calls: string[] = [];
    const state = await resumeInterrupted(
      environment,
      {
        async run(phase: string, context: HeadContext) {
          calls.push(phase);
          if (phase === "checks") return { result: "passed" };
          return { result: "reviewed", reviewedHead: context.currentHead };
        },
      },
      {
        reopenRunRepository: reopenSaved,
        hookGate: async () => ({
          detected: false,
          evidence: [],
          hookChanges: [],
        }),
      },
    );
    assert.deepEqual(calls, ["checks", "review"]);
    assert.equal(state.failedPhase, undefined);
    assert.equal(state.currentHead, editedHead);
  }));

test("interrupted runs that cannot be recovered without guessing are refused and left untouched", () =>
  withEnvironment(async (environment) => {
    const cases: [
      string,
      (saved: Record<string, unknown>) => void,
      (metadata: unknown) => { currentHead: string },
    ][] = [
      [
        "the implementation result was never recorded",
        (saved) => delete saved.implementationReport,
        reopenSaved,
      ],
      [
        "an unexpected source-git change ended the run",
        (saved) => {
          saved.status = "failed";
          saved.sourceGitDiff = { path: "/evidence", lines: 5 };
        },
        reopenSaved,
      ],
      [
        "its initialization did not complete",
        (saved) => (repositoryOf(saved).status = "initializing"),
        reopenSaved,
      ],
      [
        "the implementation result was never recorded",
        (saved) => {
          saved.status = "failed";
          delete saved.implementationReport;
        },
        reopenSaved,
      ],
      [
        "an unexpected source-git change ended the run",
        (saved) => (saved.sourceGitDiff = { path: "/evidence", lines: 5 }),
        reopenSaved,
      ],
      [
        "its initialization did not complete",
        (saved) => {
          saved.status = "failed";
          repositoryOf(saved).status = "initializing";
        },
        reopenSaved,
      ],
      [
        // Precedence: initialization is reported before a missing result, and a missing result before a source change.
        "its initialization did not complete",
        (saved) => {
          repositoryOf(saved).status = "initializing";
          delete saved.implementationReport;
          saved.sourceGitDiff = { path: "/evidence", lines: 5 };
        },
        reopenSaved,
      ],
      [
        "the implementation result was never recorded",
        (saved) => {
          delete saved.implementationReport;
          saved.sourceGitDiff = { path: "/evidence", lines: 5 };
        },
        reopenSaved,
      ],
      [
        "an interrupted run whose implementation result is recorded",
        (saved) => (saved.status = "approved"),
        reopenSaved,
      ],
      [
        "is at .* but the run's head is",
        (saved) => {
          saved.status = "checks-failed";
        },
        (metadata) => reopenAt(metadata, "5".repeat(40)),
      ],
      [
        "does not descend",
        () => {},
        () => {
          throw new Error(
            "Run repository validation failed at /run/repository: task head X does not descend from the recorded head Y; storage retained",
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
          { reopenRunRepository: reopen },
        ),
        new RegExp(message, "u"),
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      assert.equal(await readFile(path, "utf8"), before);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await rm(path);
    }
  }));

test("a checks-failed independent run resumes without an implementation result and records no interruption", () =>
  withEnvironment(async (environment) => {
    await interruptedRun(environment, (saved) => {
      saved.status = "checks-failed";
      delete saved.implementationReport;
      repositoryOf(saved).status = "initialized";
    });
    const state = await resumeInterrupted(
      environment,
      {
        async run(phase: string, context: HeadContext) {
          if (phase === "checks") return { result: "passed" };
          return { result: "reviewed", reviewedHead: context.currentHead };
        },
      },
      {
        reopenRunRepository: reopenSaved,
        hookGate: async () => ({
          detected: false,
          evidence: [],
          hookChanges: [],
        }),
      },
    );
    assert.equal(
      state.events.some((event) => event.type === "interrupted-run-recovered"),
      false,
    );
    assert.ok(state.events.some((event) => event.type === "resume"));
  }));

test("a legacy run left running is still not resumable", () =>
  withEnvironment(async (environment) => {
    const path = await savedFailedRun(environment);
    const saved = readJson(await readFile(path, "utf8"));
    assert.ok(isRecord(saved));
    delete saved.runRepository;
    saved.status = "running";
    await writeFile(path, JSON.stringify(saved));
    const before = await readFile(path, "utf8");
    await assert.rejects(
      resumeInterrupted(
        environment,
        { run: async () => assert.fail("no phase may run") },
        { reopenRunRepository: reopenSaved },
      ),
      /requires the matching task identity and a saved checks-failed state/u,
    );
    assert.equal(await readFile(path, "utf8"), before);
  }));

test("checks that fail after a flake's rerun passed are not reported as the rerun after a correction that changed nothing", () =>
  withEnvironment(async (environment) => {
    const { saved } = await interruptedRun(environment, (run) => {
      // The record a run leaves when it is stopped in review, after an unchanged correction's rerun passed.
      run.unchangedCorrection = { head: run.currentHead };
      assert.ok(Array.isArray(run.checkAttempts));
      const failed: unknown = run.checkAttempts[0];
      assert.ok(isRecord(failed));
      run.checkAttempts.push({
        ...failed,
        attempt: 2,
        result: "passed",
        findings: [],
        attribution: undefined,
      });
    });
    const state = await resumeInterrupted(
      environment,
      {
        async run(phase: string, context: { baseline?: boolean }) {
          assert.equal(phase, "checks");
          return context.baseline
            ? { result: "passed" }
            : { result: "failed", findings: ["lint"] };
        },
      },
      { reopenRunRepository: reopenSaved, report: { local: true } },
    );
    assert.equal(state.status, "checks-failed");
    assert.equal(state.unchangedCorrection?.head, saved.currentHead);
    assert.ok(isRecord(state.report) && typeof state.report.body === "string");
    assert.doesNotMatch(state.report.body, /the correction made no change/);
  }));
