// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.mjs";
import { buildPhasePrompt } from "./prompts.mjs";
import { createExploreGithub } from "./explore.mjs";

import { report, exploreFixture } from "./fixtures/explore.mjs";
import { acquireLease } from "./engine.mjs";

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
    acquireLease(f.args.at(-1), "next"),
    /single-active-task lease/
  );
  await assert.rejects(
    main(
      ["explore", "publish", ...f.args.slice(1), "--run-id", state.runId],
      f.dependencies
    ),
    /single-active-task lease/
  );
  assert.equal(f.published.length, 0);
});

test("deadline abort rejection and unconfirmed close cannot publish a report or release exclusion", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered;
  const started = new Promise((yes) => {
    entered = yes;
  });
  f.dependencies.createPhaseRunner = async () => ({
    run(_phase, { signal }) {
      entered();
      return new Promise((_, no) =>
        signal.addEventListener("abort", () => no(new Error("abort rejected")))
      );
    },
    async close() {
      throw new Error("kill sent without confirmed exit");
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  await assert.rejects(running, /kill sent without confirmed exit/);
  assert.equal(f.published.length, 0);
  assert.equal((await f.saved()).terminationReason, "deadline");
  await assert.rejects(
    acquireLease(f.args.at(-1), "next"),
    /single-active-task lease/
  );
});

test("Explore resolves a fresh Codex selection before runner creation", async (t) => {
  const f = await exploreFixture(t);
  const args = [...f.args];
  args[args.indexOf("--runner") + 1] = "sandcastle";
  args.push("--model", "current-alias", "--codex-home", "/task/auth");
  const create = f.dependencies.createPhaseRunner;
  f.dependencies.createPhaseRunner = (options, ...rest) => {
    assert.deepEqual(options.modelSelection, {
      provider: "codex",
      model: "current-alias",
    });
    return create(options, ...rest);
  };
  assert.equal(await main(args, f.dependencies), 0);
  assert.deepEqual((await f.saved()).executionConfig.modelSelection, {
    provider: "codex",
    model: "current-alias",
  });
});

test("Claude Explore persists requested identity without auth input and replays publication without a model", async (t) => {
  const f = await exploreFixture(t);
  const args = [...f.args];
  args[args.indexOf("--runner") + 1] = "sandcastle";
  args.push(
    "--provider",
    "claude",
    "--model",
    "sonnet",
    "--claude-token-file",
    "/private/operator-auth/token"
  );
  const create = f.dependencies.createPhaseRunner;
  f.dependencies.createPhaseRunner = (options, ...rest) => {
    assert.deepEqual(options.modelSelection, {
      provider: "claude",
      model: "sonnet",
    });
    assert.equal(options.codexHome, undefined);
    assert.equal(options.claudeTokenFile, "/private/operator-auth/token");
    return create(options, ...rest);
  };
  assert.equal(await main(args, f.dependencies), 0);
  const state = await f.saved();
  assert.deepEqual(state.executionConfig.modelSelection, {
    provider: "claude",
    model: "sonnet",
  });
  assert.equal(state.executionConfig.claudeTokenFile, undefined);
  f.dependencies.createPhaseRunner = () =>
    assert.fail("publication must not invoke a model");
  assert.equal(
    await main(
      [
        "explore",
        "publish",
        "--repo",
        args[args.indexOf("--repo") + 1],
        "--issue",
        String(state.issue),
        "--state-dir",
        args[args.indexOf("--state-dir") + 1],
        "--run-id",
        state.runId,
      ],
      f.dependencies
    ),
    0
  );
});

test("explicit Explore publishes a self-contained resolved finding with full discussion and distinct run identity", async (t) => {
  const f = await exploreFixture(t);
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.equal(f.tasks[0].input.comments[0].body, f.comments[0].body);
  assert.equal(f.tasks[0].request, "$(touch forbidden) `bad` {{request}}");
  assert.match(f.published[0], /Already resolved/);
  assert.match(f.published[0], /transport failure/);
  assert.match(f.published[0], new RegExp(f.head));
  const state = await f.saved();
  assert.equal(state.investigationOutcome, "complete");
  assert.equal(state.terminationReason, "normal");
  assert.equal(state.publication.status, "published");
  assert.deepEqual(state.writerIdentity, f.github.identity);
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.notEqual(f.tasks[0].id, f.tasks[1].id);
  assert.equal(f.published.length, 2);
});

test("production investigation prompt preserves data and requires bounded autonomous evidence gathering", async () => {
  const built = await buildPhasePrompt(
    "exploration",
    {
      id: "explore-test",
      title: "Question",
      request: "$(bad) {{discussion}}",
      input: { head: "a".repeat(40), comments: [{ body: "Final comment" }] },
    },
    { currentHead: "a".repeat(40), draftDirectory: "/private/runtime/drafts" },
    []
  );
  assert.equal(built.arguments.request, "$(bad) {{discussion}}");
  assert.match(built.arguments.discussion, /Final comment/);
  assert.match(built.template, /competing explanations/);
  assert.match(built.template, /Do not commit/);
  assert.equal(built.arguments.draftDirectory, "/private/runtime/drafts");
  assert.match(built.template, /meaningful.*milestones/);
  assert.match(built.template, /atomic rename/);
  assert.match(
    built.template,
    /Implementable as written: yes \/ no \/ only with answers to: …/
  );
  assert.match(built.template, /concrete questions/);
  assert.doesNotMatch(built.template, /readiness/i);
});

test("deadline aborts investigation and publishes a failure notice with a nonzero end", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  let signal;
  let closed = false;
  f.dependencies.createPhaseRunner = async () => ({
    run(_phase, context) {
      signal = context.signal;
      entered();
      return new Promise(() => {});
    },
    async close() {
      closed = true;
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  assert.equal(signal.aborted, true);
  assert.equal(closed, true);
  assert.equal(f.published.length, 1);
  assert.match(f.published[0], /deadline-terminated/);
  assert.match(f.published[0], /No usable partial report/);
  const state = await f.saved();
  assert.equal(state.terminationReason, "deadline");
  assert.equal(state.investigationOutcome, null);
  assert.equal(state.publication.status, "published");
});

test("deadline publishes the latest usable saved milestone without rescue investigation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  let investigations = 0;
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase, context) {
      investigations++;
      await writeFile(
        join(context.draftDirectory, "0001.json"),
        JSON.stringify(report)
      );
      await writeFile(
        join(context.draftDirectory, "9999.json"),
        JSON.stringify(report)
      );
      await writeFile(
        join(context.draftDirectory, "10000.json"),
        JSON.stringify({
          ...report,
          findings:
            "Latest observation: parser.test.mjs rejects empty input; transport remains untested.",
        })
      );
      await writeFile(
        join(context.draftDirectory, "0003.json"),
        '{"findings":"unfinished'
      );
      await writeFile(
        join(context.draftDirectory, "10001.json"),
        JSON.stringify({ result: "complete", findings: "not self-contained" })
      );
      await writeFile(
        join(context.draftDirectory, "10002.json"),
        JSON.stringify({ ...report, findings: "x".repeat(60001) })
      );
      entered();
      return new Promise(() => {});
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  assert.equal(investigations, 1);
  assert.match(f.published[0], /PARTIAL.*deadline-terminated/);
  assert.match(f.published[0], /Latest observation/);
  assert.match(f.published[0], /transport remains untested/);
  const state = await f.saved();
  assert.equal(state.terminationReason, "deadline");
  assert.equal(state.investigationOutcome, null);
  assert.equal(state.publication.status, "published");
  assert.match(state.latestDraft, /10000.json/);
});

test("deadline ignores unusable drafts and publishes an explicit absence of findings", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase, context) {
      await writeFile(
        join(context.draftDirectory, "0001.json"),
        JSON.stringify({
          result: "complete",
          findings: "unsupported assertion",
        })
      );
      entered();
      return new Promise(() => {});
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  assert.match(f.published[0], /No usable partial report/);
  assert.doesNotMatch(f.published[0], /unsupported assertion/);
  const state = await f.saved();
  assert.equal(state.publication.status, "published");
  assert.equal(state.terminationReason, "deadline");
  assert.equal(state.investigationOutcome, null);
});

test("deadline publication failures retain the report and deadline reason without reinvestigating", async (t) => {
  for (const mode of ["rejected", "unconfirmed", "hung"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(mode, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setTimeout"] });
      const f = await exploreFixture(subtest);
      let entered;
      const started = new Promise((resolve) => {
        entered = resolve;
      });
      let publishing;
      const publicationStarted = new Promise((resolve) => {
        publishing = resolve;
      });
      let closed = false;
      let runs = 0;
      f.dependencies.createPhaseRunner = async () => ({
        async run(_phase, context) {
          runs++;
          await writeFile(
            join(context.draftDirectory, "0001.json"),
            JSON.stringify(report)
          );
          entered();
          return new Promise(() => {});
        },
        async close() {
          closed = true;
        },
      });
      let publicationSignal;
      let observedPublication;
      const createGithub = f.dependencies.createExploreGithub;
      f.dependencies.createExploreGithub = async (options) => {
        publicationSignal = options.signal;
        return createGithub(options);
      };
      f.github.createComment = async () => {
        publishing();
        observedPublication = { closed, aborted: publicationSignal.aborted };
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
      assert.match(state.report, /PARTIAL.*deadline-terminated/);
      assert.equal(runs, 1);
      assert.deepEqual(observedPublication, { closed: true, aborted: false });
    });
  }
});

test("inconclusive evidence is successful when published, with uncertainty intact", async (t) => {
  const f = await exploreFixture(t);
  f.dependencies.createPhaseRunner = async () => ({
    async run() {
      return {
        ...report,
        result: "inconclusive",
        conclusion:
          "Insufficient evidence: transport and parser remain plausible; low confidence.",
      };
    },
  });
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.match(f.published[0], /Insufficient evidence/);
  assert.equal((await f.saved()).investigationOutcome, "inconclusive");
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
        "context-loading-failure"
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
        mode === "publication" ? "normal" : "execution-failure"
      );
      assert.equal(
        state.publication.status,
        mode === "publication" ? "failed" : "not-published"
      );
      assert.equal(
        state.investigationOutcome,
        mode === "publication" ? "complete" : null
      );
      if (mode === "publication")
        assert.match(state.report, /Observed parser.mjs:12/);
    });
  }
});

test("Explore rejects implementation and triage options before any external action", async (t) => {
  const f = await exploreFixture(t);
  for (const option of [
    "--task",
    "--branch",
    "--readiness-only",
    "--no-writers",
    "--review-pr",
    "--resume-checks",
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await assert.rejects(
      main([...f.args, option, "x"], f.dependencies),
      /Unknown Explore option/
    );
  }
  assert.equal(f.tasks.length, 0);
  assert.equal(f.published.length, 0);
});

test("investigation receives entire issue metadata and retains private runner evidence", async (t) => {
  const f = await exploreFixture(t);
  f.dependencies.createPhaseRunner = async (_options, task) => ({
    async run(_phase, context) {
      const built = await buildPhasePrompt("exploration", task, context, []);
      assert.match(built.arguments.issueDetails, /"number":9/);
      const evidence = await context.captureEvidence({
        returned: { stdout: "Observed baseline rejection" },
      });
      assert.match(
        await readFile(evidence.absolutePath, "utf8"),
        /Observed baseline rejection/
      );
      return report;
    },
  });
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.equal((await f.saved()).evidence.length, 1);
});

test("GitHub adapter loads all pages and publishes issue text as stdin using the recorded writer credential", async () => {
  const calls = [];
  const gh = async (args, options = {}) => {
    calls.push({ args, options });
    assert.equal(options.env.GH_TOKEN, "fixture-secret");
    if (args[1] === "user") return "fixture-writer";
    if (args.includes("--paginate"))
      return JSON.stringify([[{ body: "First" }], [{ body: "Last" }]]);
    if (args.includes("POST")) return '{"id":10}';
    return '{"number":9,"title":"Question","body":"Data"}';
  };
  const github = await createExploreGithub({
    repo: "owner/project",
    env: { FACTORY_WRITER_TOKEN: "fixture-secret" },
    gh,
  });
  assert.deepEqual(github.identity, {
    mode: "explicit-credential",
    login: "fixture-writer",
  });
  assert.equal((await github.getIssue(9)).number, 9);
  assert.deepEqual(await github.listComments(9), [
    { body: "First" },
    { body: "Last" },
  ]);
  await github.createComment(9, "$(bad) `data`");
  const write = calls.at(-1);
  assert.equal(write.options.input, '{"body":"$(bad) `data`"}');
  assert.ok(!write.args.includes("$(bad) `data`"));
});

test("an existing issue with an empty body can still be investigated", async (t) => {
  const f = await exploreFixture(t);
  f.github.getIssue = async () => ({
    number: 9,
    title: "Question in title",
    body: null,
  });
  assert.equal(await main(f.args, f.dependencies), 0);
});

test("a transient writer lookup failure still publishes an attributed report", async (t) => {
  const f = await exploreFixture(t);
  let lookups = 0;
  f.dependencies.createExploreGithub = (options) =>
    createExploreGithub({
      ...options,
      env: {},
      gh: async (args, callOptions) => {
        if (args[1] === "user") {
          if (++lookups === 1) throw new Error("Temporary identity failure");
          return "actual-writer";
        }
        if (args.includes("POST")) {
          f.published.push(JSON.parse(callOptions.input).body);
          return JSON.stringify({ id: 123, user: { login: "actual-writer" } });
        }
        if (args.includes("--paginate")) return "[[]]";
        return JSON.stringify({ number: 9, title: "Question", body: "Data" });
      },
    });
  assert.equal(await main(f.args, f.dependencies), 0);
  const state = await f.saved();
  assert.deepEqual(state.writerIdentity, {
    mode: "gh-fallback",
    login: "actual-writer",
  });
  assert.match(f.published[0], /Writer: .*"login":"actual-writer"/);
  assert.equal(state.report, f.published[0]);
  assert.equal(state.publication.status, "published");
});

test("a publication without a comment identity is not reported as successful", async (t) => {
  const f = await exploreFixture(t);
  f.github.createComment = async () => ({ id: null });
  assert.equal(await main(f.args, f.dependencies), 1);
  assert.equal((await f.saved()).publication.status, "failed");
});

test("an unavailable writer identity prevents unattributed publication", async (t) => {
  const f = await exploreFixture(t);
  f.dependencies.createExploreGithub = (options) =>
    createExploreGithub({
      ...options,
      env: {},
      gh: async (args) => {
        assert.equal(args[1], "user");
        throw new Error("Identity unavailable");
      },
    });
  assert.equal(await main(f.args, f.dependencies), 1);
  assert.equal(f.tasks.length, 0);
  assert.equal(f.published.length, 0);
  assert.equal((await f.saved()).publication.status, "not-published");
});

test("deadline during target lookup validates with the fresh publisher before writing", async (t) => {
  for (const target of ["pull-request", "missing", "unreadable", "issue"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(target, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setTimeout"] });
      const f = await exploreFixture(subtest);
      let entered;
      const started = new Promise((resolve) => {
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
        assert.equal(signal.aborted, false);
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
        target === "issue" ? "published" : "failed"
      );
      assert.match(state.report, /No usable partial report/);
    });
  }
});

test("deadline target validation is bounded and cannot publish after its window expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  let validating;
  const validationStarted = new Promise((resolve) => {
    validating = resolve;
  });
  let finishValidation;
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
  finishValidation({ number: 9, title: "Late issue", body: null });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.published.length, 0);
  const state = await f.saved();
  assert.equal(state.terminationReason, "deadline");
  assert.equal(state.publication.status, "failed");
  assert.match(state.publication.error, /timed out/);
});
