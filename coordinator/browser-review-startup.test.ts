// What the reviewer is told about the browser, and what happens when it cannot start or the run is cut short.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";
import {
  CHROMIUM_OUTPUT,
  failedStartup,
  FIXTURE_TOOLS,
  PRIMARY,
  withBrowserRunner,
  type AgentRun,
  type FakeSandbox,
} from "./browser-review-fixtures.ts";
import { buildPhasePrompt, prReviewFollowUp } from "./prompts.ts";

const guidance = (sandbox: FakeSandbox) =>
  sandbox.runs[0]!.promptArgs.browserValidation!;
const screenshotDirectory = (text: string) =>
  /`([^`]*\/screenshots)`/u.exec(text)![1]!;

test("the reviewer gets the tooling, a loopback fixture server, a private screenshot directory and how to cite it", () => {
  let mode: number | undefined;
  let directory = "";
  return withBrowserRunner(
    {
      script: {
        agent: async (run: AgentRun) => {
          directory = screenshotDirectory(run.promptArgs.browserValidation!);
          mode = (await stat(directory)).mode & 0o777;
        },
      },
    },
    async (harness) => {
      await harness.review();

      const [review] = harness.agentSandboxes();
      const text = guidance(review!);
      assert.ok(text.includes(FIXTURE_TOOLS.playwrightModule));
      assert.ok(
        text.includes(
          "VITE_USE_MOCK=true node node_modules/vite/bin/vite.js --host 127.0.0.1",
        ),
      );
      assert.match(text, /fixture.*flow.*viewport/su);
      assert.match(text, /Open the image and look at it/u);
      assert.match(text, /point that needs the browser[^.]*could not settle/u);
      assert.doesNotMatch(text, /`question`/u);
      assert.doesNotMatch(text, /\{\{/u, "every placeholder is filled");
      assert.equal(mode, 0o700);
      assert.ok(
        !relative(harness.runtimeDirectory, directory).startsWith(".."),
        directory,
      );
    },
  );
});

test("the review prompt carries the guidance where an opted-in run supplies it, and nothing elsewhere", async () => {
  const task = { id: "t", request: "r", input: { head: "1".repeat(40) } };
  const context = { currentHead: "1".repeat(40) };
  const built = async (phase: string, extra: Record<string, string> = {}) => {
    const prompt = await buildPhasePrompt(
      phase,
      task,
      { ...context, ...extra },
      [],
    );
    return {
      template: prompt.template,
      arguments: prompt.arguments as Record<string, string>,
      followUp: prompt.followUp as Record<string, string>,
    };
  };
  const supplied = { browserValidation: "## Browser validation" };
  const plain = await built("review");
  // The browser text ends the check prompt, a resumed turn: the first prompt has none.
  assert.equal(plain.followUp.browserValidation, "");
  assert.equal(plain.arguments.browserValidation, undefined);
  assert.doesNotMatch(
    plain.template,
    /playwright|chromium|browser validation/iu,
  );
  const opted = await built("review", supplied);
  assert.equal(opted.followUp.browserValidation, "## Browser validation");
  const check = await prReviewFollowUp("implement-review-check", {
    values: opted.followUp,
  });
  assert.ok(check.endsWith("## Browser validation"));
  for (const phase of ["implementation", "correction", "exploration"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- One template at a time.
    const other = await built(phase, supplied);
    assert.ok(!("browserValidation" in other.arguments), phase);
  }
});

test("a browser that fails to start leaves the primary error, an evidence record and a review without the grant", () =>
  withBrowserRunner({ script: { startup: failedStartup } }, async (harness) => {
    const result = await harness.review();

    assert.equal(result.result, "reviewed");
    const [model, review] = harness.sandboxes;
    assert.equal(review!.closed, true);
    assert.deepEqual(harness.agentSandboxes(), [model]);
    const text = guidance(model!);
    assert.ok(text.includes(PRIMARY), text);
    assert.ok(!text.includes("<launching>"), "bounded, not the whole log");
    assert.match(text, /could not settle/u);
    assert.doesNotMatch(text, /`question`/u);
    assert.deepEqual(
      harness.evidence.flatMap((item) => item.browserValidation ?? []),
      [
        {
          status: "unavailable",
          repository: "relomy/dk_dashboard",
          error: PRIMARY,
          diagnostic: "review-7-review-1-browser-startup.log",
        },
      ],
    );
    assert.ok(
      (
        await readFile(
          join(
            harness.stateDirectory,
            "diagnostics",
            harness.taskId,
            "review-7-review-1-browser-startup.log",
          ),
          "utf8",
        )
      ).includes(CHROMIUM_OUTPUT.trim()),
      "the whole output is kept privately",
    );
  }));

const standardsNotices = (harness: { sandboxes: FakeSandbox[] }): string[] =>
  harness.sandboxes.flatMap((sandbox) =>
    sandbox.standardsRuns.map((run) => run.promptArgs.repositoryNotice!),
  );

test("the standards review is told the screenshots come later only when the browser starts", async () => {
  await withBrowserRunner({}, async (harness) => {
    await harness.review();
    const [notice] = standardsNotices(harness);
    assert.match(notice!, /judged later in this run/u);
  });
  await withBrowserRunner(
    { script: { startup: failedStartup } },
    async (harness) => {
      await harness.review();
      const notices = standardsNotices(harness);
      assert.equal(notices.length, 1);
      assert.doesNotMatch(notices[0]!, /judged later in this run/u);
    },
  );
});

test("a startup that hangs is ended by the host's own deadline, which closes the sandbox", () =>
  withBrowserRunner(
    {
      startupTimeoutMs: 50,
      script: { startup: () => new Promise(() => {}) },
    },
    async (harness) => {
      await harness.review();

      const [model, review] = harness.sandboxes;
      assert.equal(review!.closed, true);
      assert.deepEqual(harness.agentSandboxes(), [model]);
      assert.ok(
        guidance(model!).includes("Browser startup did not finish within 50ms"),
      );
    },
  ));

test("a run aborted during browser startup ends with the abort, without starting the reviewer", () => {
  const controller = new AbortController();
  return withBrowserRunner(
    {
      script: {
        startup: () => {
          controller.abort(new Error("Run exceeded its deadline"));
          return new Promise(() => {});
        },
      },
    },
    async (harness) => {
      await assert.rejects(
        harness.review({ signal: controller.signal }),
        /Run exceeded its deadline/u,
      );
      assert.equal(harness.sandboxes[1]!.closed, true);
      assert.deepEqual(harness.agentSandboxes(), []);
    },
  );
});

test("the run's deadline closes the review sandbox from the host while the reviewer is still running", () => {
  const controller = new AbortController();
  return withBrowserRunner(
    {
      script: {
        // A native run that ends only because its sandbox was closed.
        agent: async (_run, closed) => {
          controller.abort(new Error("Run exceeded its deadline"));
          await closed;
          throw new Error("agent process was killed");
        },
      },
    },
    async (harness) => {
      await assert.rejects(
        harness.review({ signal: controller.signal }),
        /Run exceeded its deadline|agent process was killed/u,
      );
      assert.equal(harness.sandboxes[1]!.closed, true);
      assert.equal(harness.sandboxes[0]!.closed, false);
    },
  );
});

test("closing the runner during a review closes the review sandbox too", () => {
  const started = Promise.withResolvers<void>();
  return withBrowserRunner(
    {
      script: {
        agent: async (_run, closed) => {
          started.resolve();
          await closed;
          throw new Error("agent process was killed");
        },
      },
    },
    async (harness) => {
      const review = assert.rejects(harness.review());
      await started.promise;
      await harness.runner.close();
      await review;
      assert.deepEqual(
        harness.sandboxes.map((sandbox) => sandbox.closed),
        [true, true],
      );
    },
  );
});

test("a setup failure in the review sandbox names the commit it set up, not the run's starting commit", () =>
  withBrowserRunner(
    {
      setupCommands: ["npm ci"],
      script: {
        setup: (position) => ({
          exitCode: position === 0 ? 0 : 1,
          stdout: "",
          stderr: "registry unavailable",
        }),
      },
    },
    async (harness) => {
      const failure = await harness.review().then(
        () => assert.fail("the review must not run"),
        (error: unknown) =>
          error as Error & { setupFailure?: { commit?: string } },
      );

      assert.match(failure.message, /failed in the review sandbox/u);
      assert.equal(failure.setupFailure?.commit, harness.context().currentHead);
      assert.deepEqual(harness.agentSandboxes(), []);
      assert.equal(harness.sandboxes[1]!.closed, true);
    },
  ));

// An unlisted change is not a change that requires nothing.
test("a change whose paths cannot be listed fails the review before the reviewer starts, naming the diff", () =>
  withBrowserRunner(
    {
      script: {
        diff: () => ({ exitCode: 128, stdout: "", stderr: "bad revision" }),
      },
    },
    async (harness) => {
      await assert.rejects(
        harness.review(),
        /Cannot tell whether screenshots are required: `git diff --name-only --no-renames -z [a-f0-9]{40}\.\.\.HEAD` failed/u,
      );
      assert.deepEqual(harness.agentSandboxes(), []);
    },
  ));
