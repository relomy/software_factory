// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./cli.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import { report } from "./fixtures/explore.mjs";
import { acquireLease } from "./lease.ts";

test("uncertain Explore cleanup blocks publication and another acquisition", async (t) => {
  const f = await exploreFixture(t);
  f.dependencies.createPhaseRunner = async () => ({
    async run() {
      return report;
    },
    async close() {
      throw new Error("children may still run");
    },
  });
  assert.equal(await main(f.args, f.dependencies), 1);
  assert.equal(f.published.length, 0);
  const state = await f.saved();
  assert.match(state.cleanupError, /children may still run/);
  await assert.rejects(
    acquireLease(f.args.at(-1)!, "next"),
    /single-active-task lease/,
  );
  await assert.rejects(
    main(
      ["explore", "publish", ...f.args.slice(1), "--run-id", state.runId],
      f.dependencies,
    ),
    /single-active-task lease/,
  );
  assert.equal(f.published.length, 0);
});

test("context failures stop before investigation or publication without silently dropping data", async (t) => {
  for (const mode of [
    "unreadable",
    "incomplete",
    "oversize",
    "pull-request",
    "missing",
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(mode, async (subtest) => {
      const f = await exploreFixture(subtest);
      if (mode === "unreadable")
        f.github.listComments = async () => {
          throw new Error("Cannot read page 2");
        };
      if (mode === "incomplete") f.github.listComments = async () => [];
      if (mode === "oversize") f.comments.push({ body: "x".repeat(65536) });
      if (mode === "pull-request")
        f.github.getIssue = async () => ({
          number: 9,
          title: "PR",
          body: "B",
          pull_request: {},
        });
      if (mode === "missing") f.github.getIssue = async () => null;
      assert.equal(await main(f.args, f.dependencies), 1);
      assert.equal(f.tasks.length, 0);
      assert.equal(f.published.length, 0);
      assert.equal(
        (await f.saved()).terminationReason,
        "context-loading-failure",
      );
    });
  }
});

test("execution and publication failures preserve truthful separate statuses and useful saved report", async (t) => {
  for (const mode of ["execution", "malformed", "publication"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(mode, async (subtest) => {
      const f = await exploreFixture(subtest);
      if (mode === "execution")
        f.dependencies.createPhaseRunner = async () => ({
          async run() {
            throw new Error("Model unavailable");
          },
        });
      if (mode === "malformed")
        f.dependencies.createPhaseRunner = async () => ({
          async run() {
            return { result: "complete", findings: "private/path only" };
          },
        });
      if (mode === "publication")
        f.github.createComment = async () => {
          throw new Error("GitHub unavailable");
        };
      assert.equal(await main(f.args, f.dependencies), 1);
      const state = await f.saved();
      assert.equal(
        state.terminationReason,
        mode === "publication" ? "normal" : "execution-failure",
      );
      assert.equal(
        state.publication.status,
        mode === "publication" ? "failed" : "not-published",
      );
      assert.equal(
        state.investigationOutcome,
        mode === "publication" ? "complete" : null,
      );
      if (mode === "publication")
        assert.match(state.report, /Observed parser.mjs:12/);
    });
  }
});
