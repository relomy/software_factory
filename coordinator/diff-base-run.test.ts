// Whole coordinator runs through the CLI and its own phase runner factory: what `.factory.json` setup and check
// commands see as FACTORY_DIFF_BASE in every sandbox of an implement run and of a PR-head review.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { withDashboard } from "./browser-run-fixtures.ts";
import {
  diffBaseProbe,
  type FileSandbox,
} from "./browser-run-sandbox-fakes.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

// The sandbox a fake was: the review sandbox has the browser grant, the checks sandboxes mount the host /tmp, and the
// baseline is the checks sandbox set up on `baselineCommit` (none on a review run, whose checks run on its start).
const scopeOf = (sandbox: FileSandbox, baselineCommit: string | undefined) =>
  sandbox.options.machServices
    ? "review"
    : sandbox.options.mounts.some((mount) => mount.hostPath === "/tmp")
      ? sandbox.setUpAt === baselineCommit
        ? "baseline"
        : "checks"
      : "model";

// Per scope, what each setup and check probe printed, in the order the sandboxes opened.
const seenByScope = (
  sandboxes: FileSandbox[],
  baselineCommit: string | undefined,
) => {
  const seen: Record<string, string[]> = {};
  for (const sandbox of sandboxes)
    for (const { kind, value } of sandbox.diffBaseProbes)
      (seen[scopeOf(sandbox, baselineCommit)] ??= []).push(`${kind} ${value}`);
  return seen;
};

test("an implement run's setup and check commands see its starting commit as FACTORY_DIFF_BASE in the model, checks, baseline and review sandboxes", () =>
  withDashboard(
    async (dashboard) => {
      const run = await dashboard.implement();

      assert.equal(run.state.status, "human-review", run.state.error);
      const { startingCommit } = run.state;
      assert.match(startingCommit, /^[a-f0-9]{40}$/u);
      const seen = seenByScope(run.sandboxes, startingCommit);
      assert.deepEqual(Object.keys(seen).sort(), [
        "baseline",
        "checks",
        "model",
        "review",
      ]);
      for (const [scope, probes] of Object.entries(seen)) {
        assert.ok(probes.includes(`setup ${startingCommit}`), scope);
        assert.ok(
          probes.every((probe) => probe.endsWith(` ${startingCommit}`)),
          `${scope}: ${probes.join(", ")}`,
        );
      }
      for (const scope of ["checks", "baseline"])
        assert.ok(seen[scope]!.includes(`check ${startingCommit}`), scope);
    },
    { diffBaseProbes: true },
  ));

test("a PR-head review's check commands see the merge-base with the target branch as FACTORY_DIFF_BASE, not the pull request head", () =>
  withDashboard(
    async (dashboard) => {
      const run = await dashboard.reviewPullRequest();

      assert.equal(run.state.status, "human-review", run.state.error);
      const prHead = run.state.startingCommit;
      const mergeBase = git(dashboard.source, "merge-base", prHead, "main");
      assert.notEqual(mergeBase, prHead);
      const seen = seenByScope(run.sandboxes, undefined);
      assert.ok(
        seen.checks?.includes(`check ${mergeBase}`),
        String(seen.checks),
      );
      for (const [scope, probes] of Object.entries(seen))
        assert.ok(
          probes.every((probe) => probe.endsWith(` ${mergeBase}`)),
          `${scope}: ${probes.join(", ")}`,
        );
    },
    { diffBaseProbes: true },
  ));

test("--resume-checks of a saved run with no review record succeeds, and its check commands see its starting commit as FACTORY_DIFF_BASE", () =>
  withDashboard(async (dashboard) => {
    const { source } = dashboard;
    // The checks stay red, on the head and on the baseline alike, until the marker outside the checkout goes.
    const red = join(dirname(source), "red");
    await writeFile(red, "");
    await writeFile(
      join(source, ".factory.json"),
      JSON.stringify({
        setup: [diffBaseProbe("setup")],
        checks: [`test ! -f '${red}'`, diffBaseProbe("check")],
      }),
    );
    git(source, "commit", "-q", "-am", "checks red until the marker goes");
    const head = git(source, "rev-parse", "HEAD");
    const taskPath = join(dirname(source), "task.json");
    const task = {
      id: "resumable",
      request: "Add the feature",
      input: { head },
    };
    await writeFile(taskPath, JSON.stringify(task));
    const run = ["run", "--task", taskPath, "--branch", "factory/resumable"];
    const started = await dashboard.run(run);
    assert.equal(started.state.status, "checks-failed", started.state.error);
    assert.equal(Object.hasOwn(started.state, "pullRequestReview"), false);

    await rm(red);
    const resumed = await dashboard.run([...run, "--resume-checks"]);

    assert.equal(resumed.code, 0, resumed.stderr.join("\n"));
    const probes = resumed.sandboxes.flatMap((sandbox) =>
      sandbox.diffBaseProbes.map(({ kind, value }) => `${kind} ${value}`),
    );
    assert.ok(probes.includes(`check ${head}`), probes.join(", "));
    assert.ok(
      probes.every((probe) => probe.endsWith(` ${head}`)),
      probes.join(", "),
    );
  }));
