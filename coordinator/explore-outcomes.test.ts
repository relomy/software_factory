// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { main } from "./cli.ts";
import { buildPhasePrompt } from "./prompts.ts";
import { exploreFixture, type PhaseContext } from "./explore-fixtures.ts";
import { report } from "./fixtures/explore.ts";

// `buildPhasePrompt` types `arguments` as a string record; this is the shape the tests read.
interface BuiltPrompt {
  template: string;
  arguments: Record<string, string | null | undefined>;
}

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
    "/private/operator-auth/token",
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
        args[args.indexOf("--repo") + 1]!,
        "--issue",
        String(state.issue),
        "--state-dir",
        args[args.indexOf("--state-dir") + 1]!,
        "--run-id",
        state.runId,
      ],
      f.dependencies,
    ),
    0,
  );
});

test("explicit Explore publishes a self-contained resolved finding with full discussion and distinct run identity", async (t) => {
  const f = await exploreFixture(t);
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.equal(f.tasks[0]!.input.comments[0]!.body, f.comments[0]!.body);
  assert.equal(f.tasks[0]!.request, "$(touch forbidden) `bad` {{request}}");
  assert.match(f.published[0]!, /Already resolved/);
  assert.match(f.published[0]!, /transport failure/);
  assert.match(f.published[0]!, new RegExp(f.head));
  const state = await f.saved();
  assert.equal(state.investigationOutcome, "complete");
  assert.equal(state.terminationReason, "normal");
  assert.equal(state.publication.status, "published");
  assert.deepEqual(state.writerIdentity, f.github.identity);
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.notEqual(f.tasks[0]!.id, f.tasks[1]!.id);
  assert.equal(f.published.length, 2);
});

test("production investigation prompt preserves data and requires bounded autonomous evidence gathering", async () => {
  const built: BuiltPrompt = await buildPhasePrompt(
    "exploration",
    {
      id: "explore-test",
      title: "Question",
      request: "$(bad) {{discussion}}",
      input: { head: "a".repeat(40), comments: [{ body: "Final comment" }] },
    },
    { currentHead: "a".repeat(40), draftDirectory: "/private/runtime/drafts" },
    [],
  );
  assert.equal(built.arguments.request, "$(bad) {{discussion}}");
  assert.match(built.arguments.discussion!, /Final comment/);
  assert.match(built.template, /competing explanations/);
  assert.match(built.template, /Do not commit/);
  assert.match(built.arguments.draftSection!, /: \/private\/runtime\/drafts/);
  assert.match(built.arguments.draftSection!, /meaningful.*milestones/);
  assert.match(built.arguments.draftSection!, /atomic rename/);
  // The verdicts are their own section, between the field list and the example.
  const verdictLine =
    built.template.match(/^## Verdict\n[\s\S]*?(?=^Example of )/mu)?.[0] ?? "";
  assert.notEqual(verdictLine, "");
  assert.doesNotMatch(built.template, /needs-a-human/u);
  for (const pattern of [
    /"easy-call": the right change is clear.*you would expect its pull request to need only a glance/u,
    /A one-way door is never "easy-call"/u,
    /"needs-decision": the owner must decide something: scope, a name, a policy, a trade-off, or whether the work is still wanted \(closing as not planned is a decision\)/u,
    /"needs-info": facts only the reporter has/u,
    /"blocked": it waits on something outside this repository\./u,
    /"resolved": everything the issue asks for is already in the code.*Cite each requirement with its file and line.*count a requirement toward "resolved" only when you checked it fully/u,
    /"stale": the premise no longer holds, or only part of it does; name the claim that failed and what remains/u,
    /everything the issue asks for is already in the code, and anything remaining rules it out/u,
    /clear enough to rewrite the issue around without the owner deciding anything, choose "stale"/u,
    /say in keyPoints which part, with its file:line, so the decision is about the remainder only/u,
  ])
    assert.match(verdictLine, pattern);
  assert.match(built.template, /- keyPoints: an array of 1 to 5/u);
  assert.match(built.template, /only for something the owner must decide/u);
  assert.match(built.template, /cited with its file and line, not asked/u);
  assert.match(
    built.template,
    /only partly checked is reported as unverified/u,
  );
  assert.match(built.template, /Reading this repository is never one of them/u);
  assert.doesNotMatch(built.template, /Implementable as written/u);
  assert.match(built.template, /concrete questions/);
  assert.doesNotMatch(built.template, /readiness/i);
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
  assert.match(f.published[0]!, /Insufficient evidence/);
  assert.equal((await f.saved()).investigationOutcome, "inconclusive");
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
      /Unknown Explore option/,
    );
  }
  assert.equal(f.tasks.length, 0);
  assert.equal(f.published.length, 0);
});

test("investigation receives the issue summary and retains private runner evidence", async (t) => {
  const f = await exploreFixture(t);
  f.dependencies.createPhaseRunner = async (_options, task) => ({
    async run(_phase, context: PhaseContext) {
      const built: BuiltPrompt = await buildPhasePrompt(
        "exploration",
        task as Parameters<typeof buildPhasePrompt>[1],
        context,
        [],
      );
      assert.match(built.arguments.issueDetails!, /"number":9/);
      const evidence = await context.captureEvidence({
        returned: { stdout: "Observed baseline rejection" },
      });
      assert.match(
        await readFile(evidence.absolutePath, "utf8"),
        /Observed baseline rejection/,
      );
      return report;
    },
  });
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.equal((await f.saved()).evidence.length, 1);
});

test("the context envelope counts the issue summary, not the REST payload around it", async (t) => {
  const f = await exploreFixture(t);
  const getIssue = f.github.getIssue;
  f.github.getIssue = async () => ({
    ...((await getIssue(9)) as object),
    timeline_url: "https://api.github.com/".repeat(4000),
  });
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.equal(f.tasks.length, 1);
});

test("an existing issue with an empty body can still be investigated", async (t) => {
  const f = await exploreFixture(t);
  f.github.getIssue = async () => ({
    number: 9,
    title: "Question in title",
    body: null,
    user: { login: "operator" },
    author_association: "OWNER",
  });
  assert.equal(await main(f.args, f.dependencies), 0);
});

test("a publication without a comment identity is not reported as successful", async (t) => {
  const f = await exploreFixture(t);
  f.github.createComment = async () => ({ id: null });
  assert.equal(await main(f.args, f.dependencies), 1);
  assert.equal((await f.saved()).publication.status, "failed");
});
