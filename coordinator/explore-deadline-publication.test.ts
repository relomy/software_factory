// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.ts";
import { exploreFixture, type PhaseContext } from "./explore-fixtures.ts";
import { report } from "./fixtures/explore.mjs";

test("deadline publication failures retain the report and deadline reason without reinvestigating", async (t) => {
  for (const mode of ["rejected", "unconfirmed", "hung"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(mode, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setTimeout"] });
      const f = await exploreFixture(subtest);
      let entered: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let publishing: () => void;
      const publicationStarted = new Promise<void>((resolve) => {
        publishing = resolve;
      });
      let closed = false;
      let runs = 0;
      f.dependencies.createPhaseRunner = async () => ({
        async run(_phase, context: PhaseContext) {
          runs++;
          await writeFile(
            join(context.draftDirectory, "0001.json"),
            JSON.stringify(report),
          );
          entered();
          return new Promise(() => {});
        },
        async close() {
          closed = true;
        },
      });
      let publicationSignal: AbortSignal | undefined;
      let observedPublication;
      const createGithub = f.dependencies.createExploreGithub;
      f.dependencies.createExploreGithub = async (options) => {
        publicationSignal = options.signal;
        return createGithub(options);
      };
      f.github.createComment = async () => {
        publishing();
        observedPublication = { closed, aborted: publicationSignal!.aborted };
        if (mode === "rejected") throw new Error("GitHub unavailable");
        if (mode === "unconfirmed") return {};
        return new Promise(() => {});
      };
      const running = main(f.args, f.dependencies);
      await started;
      subtest.mock.timers.tick(30 * 60_000);
      await publicationStarted;
      if (mode === "hung") subtest.mock.timers.tick(30_000);
      assert.equal(await running, 1);
      const state = await f.saved();
      assert.equal(state.terminationReason, "deadline");
      assert.equal(state.investigationOutcome, null);
      assert.equal(state.publication.status, "failed");
      assert.match(
        state.report,
        /\*\*Outcome:\*\* ⏱ Timed out[^]*Verdict: none \(partial\)/,
      );
      assert.equal(runs, 1);
      assert.deepEqual(observedPublication, { closed: true, aborted: false });
    });
  }
});

test("deadline during target lookup validates with the fresh publisher before writing", async (t) => {
  for (const target of ["pull-request", "missing", "unreadable", "issue"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(target, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setTimeout"] });
      const f = await exploreFixture(subtest);
      let entered: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let connections = 0;
      f.dependencies.createExploreGithub = async ({ signal }) => {
        if (++connections === 1)
          return {
            ...f.github,
            getIssue() {
              entered();
              return new Promise(() => {});
            },
          };
        assert.equal(signal!.aborted, false);
        return {
          ...f.github,
          async getIssue() {
            if (target === "unreadable") throw new Error("Lookup unavailable");
            if (target === "missing") return null;
            return {
              number: 9,
              title: "Target",
              body: null,
              ...(target === "pull-request" ? { pull_request: {} } : {}),
            };
          },
        };
      };
      const running = main(f.args, f.dependencies);
      await started;
      subtest.mock.timers.tick(30 * 60_000);
      assert.equal(await running, 1);
      assert.equal(f.tasks.length, 0);
      assert.equal(f.published.length, target === "issue" ? 1 : 0);
      const state = await f.saved();
      assert.equal(state.terminationReason, "deadline");
      assert.equal(
        state.publication.status,
        target === "issue" ? "published" : "failed",
      );
      assert.match(state.report, /No usable partial report/);
    });
  }
});

test("deadline target validation is bounded and cannot publish after its window expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let validating: () => void;
  const validationStarted = new Promise<void>((resolve) => {
    validating = resolve;
  });
  let finishValidation: (issue: {
    number: number;
    title: string;
    body: null;
  }) => void;
  let connections = 0;
  f.dependencies.createExploreGithub = async () => ({
    ...f.github,
    getIssue() {
      if (++connections === 1) {
        entered();
        return new Promise(() => {});
      }
      validating();
      return new Promise((resolve) => {
        finishValidation = resolve;
      });
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  await validationStarted;
  t.mock.timers.tick(30_000);
  assert.equal(await running, 1);
  finishValidation!({ number: 9, title: "Late issue", body: null });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.published.length, 0);
  const state = await f.saved();
  assert.equal(state.terminationReason, "deadline");
  assert.equal(state.publication.status, "failed");
  assert.match(state.publication.error, /timed out/);
});
