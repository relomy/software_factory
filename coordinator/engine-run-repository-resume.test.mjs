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
          return { result: "reviewed", reviewedHead: context.currentHead };
        },
      },
      {
        // The recorded repository's task ref is ahead of the saved head: the commit predates the state save.
        reopenRunRepository: (metadata) => ({
          ...metadata,
          currentHead: newerHead,
        }),
        hookGate: async () => ({ detected: false, evidence: [] }),
      },
    );
    assert.deepEqual(calls, [
      ["checks", newerHead],
      ["review", newerHead],
    ]);
    assert.equal(state.runRepository.currentHead, newerHead);
    const reconciled = state.events.find(
      (event) => event.type === "head-reconciled",
    );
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
    const calls = [];
    const state = await resumeInterrupted(
      environment,
      {
        async run(phase, context) {
          calls.push(phase);
          if (phase === "checks") return { result: "passed" };
          return { result: "reviewed", reviewedHead: context.currentHead };
        },
      },
      {
        reopenRunRepository: (metadata) => metadata,
        hookGate: async () => ({ detected: false, evidence: [] }),
      },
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
      saved.runRepository.status = "initialized";
    });
    const state = await resumeInterrupted(
      environment,
      {
        async run(phase, context) {
          if (phase === "checks") return { result: "passed" };
          return { result: "reviewed", reviewedHead: context.currentHead };
        },
      },
      {
        reopenRunRepository: (metadata) => metadata,
        hookGate: async () => ({ detected: false, evidence: [] }),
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
    const saved = JSON.parse(await readFile(path, "utf8"));
    delete saved.runRepository;
    saved.status = "running";
    await writeFile(path, JSON.stringify(saved));
    const before = await readFile(path, "utf8");
    await assert.rejects(
      resumeInterrupted(
        environment,
        { run: async () => assert.fail("no phase may run") },
        { reopenRunRepository: (metadata) => metadata },
      ),
      /requires the matching task identity and a saved checks-failed state/u,
    );
    assert.equal(await readFile(path, "utf8"), before);
  }));
