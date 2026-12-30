// The model of an Explore request: the issue's provenance footer, then the Explore default, chosen after the author
// check and saved with its source; an entry that cannot be used refuses the request before any model work.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { main } from "./cli.ts";
import { composeRunRecord } from "./run-record.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import {
  ALLOWLIST,
  allowedModelSelection,
  DEFAULT_MODELS,
} from "./model-allowlist.ts";
import { publishArgs } from "./explore-publish-fixtures.ts";
import type { RunnerArguments } from "./cli-config-fixtures.ts";

const CREDENTIALS = [
  "--codex-home",
  "/private/codex-home",
  "--claude-token-file",
  "/private/token",
];

// The Explore CLI seam on the sandcastle runner (a fake one), over an issue with the given body.
async function requestFixture(t: TestContext, body: string) {
  const f = await exploreFixture(t);
  f.args[f.args.indexOf("fixture")] = "sandcastle";
  f.args.push(...CREDENTIALS);
  const getIssue = f.github.getIssue;
  f.github.getIssue = async () => ({
    ...((await getIssue(9)) as object),
    body,
  });
  const runners: RunnerArguments[0][] = [];
  const createPhaseRunner = f.dependencies.createPhaseRunner;
  f.dependencies.createPhaseRunner = async (...args) => {
    runners.push(structuredClone(args[0]));
    return createPhaseRunner(...args);
  };
  const saved = async () => {
    const state = await f.saved();
    return state as typeof state & {
      executionConfig: Record<string, unknown>;
    };
  };
  return { ...f, runners, saved };
}

for (const [name, body, selection, source] of [
  [
    "a footer entry",
    "Look.\n\nModel: `codex/gpt-6.1-terra`",
    { provider: "codex", model: "gpt-6.1-terra" },
    "request footer",
  ],
  [
    "a claude footer entry",
    "Model: `claude/claude-sonnet-5-5`",
    { provider: "claude", model: "claude-sonnet-5-5" },
    "request footer",
  ],
  [
    "no footer",
    "Look.",
    allowedModelSelection(DEFAULT_MODELS.explore),
    "default for explore",
  ],
] as const)
  test(`explore with ${name} saves ${selection.model} and its source, and reports both`, async (t) => {
    const f = await requestFixture(t, body);
    assert.equal(await main(f.args, f.dependencies), 0);
    const { executionConfig } = await f.saved();
    assert.deepEqual(executionConfig.modelSelection, selection);
    assert.equal(executionConfig.modelSelectionSource, source);
    assert.equal(executionConfig.model, selection.model);
    assert.deepEqual(f.runners[0]!.modelSelection, selection);
    const codex = selection.provider === "codex";
    assert.equal(
      f.runners[0]!.codexHome,
      codex ? "/private/codex-home" : undefined,
    );
    assert.equal(executionConfig.codexHome, f.runners[0]!.codexHome);
    assert.equal(
      f.runners[0]!.claudeTokenFile,
      codex ? undefined : "/private/token",
    );
    assert.equal(executionConfig.claudeTokenFile, undefined);
    assert.ok(
      f.published[0]!.includes(
        `Requested model: ${selection.provider} / ${selection.model} (${source})\n`,
      ),
      f.published[0],
    );
  });

const ALLOWED = `Allowed entries: ${ALLOWLIST.map((entry) => `\`${entry}\``).join(", ")}.`;

for (const [name, body, reason] of [
  [
    "an unlisted model",
    "Model: `codex/gpt-nope`",
    /^Reason: Model `codex\/gpt-nope` is not allowed\. /mu,
  ],
  [
    "a duplicate entry",
    "Model: `codex/gpt-dupe` · Model: `codex/gpt-dupe`",
    /^Reason: Duplicate Model: entry .*malformed/mu,
  ],
  ["a malformed entry", "Model: gpt-bare", /^Reason: Malformed Model: entry/mu],
  [
    "a value outside the plain shape",
    "Model: `codex/gpt nope`",
    /^Reason: The `Model:` value is malformed\. /mu,
  ],
] as const)
  test(`explore refuses ${name} before model work, with one issue comment`, async (t) => {
    const f = await requestFixture(t, body);
    // A repeated request does not stack the comment.
    assert.equal(await main(f.args, f.dependencies), 1);
    assert.equal(await main(f.args, f.dependencies), 1);
    assert.equal(f.runners.length, 0);
    // A refused request is not accepted, so its conversation is left alone.
    assert.deepEqual(f.locked, []);
    assert.equal(f.published.length, 1);
    const comment = f.published[0]!;
    assert.match(comment, /^<!-- software-factory-request-refusal:/u);
    assert.match(comment, reason);
    assert.ok(comment.includes(ALLOWED), comment);
    assert.doesNotMatch(comment, /gpt-dupe|gpt-bare|gpt nope|agent:implement/u);
    // The run's own record names the refusal, not a context-loading fault.
    const record = composeRunRecord(await f.saved());
    assert.equal(record.explore?.terminationReason, "model-refused");
    assert.equal(record.stopCategory, "refusal");
  });

test("explore refuses an untrusted author's issue for its author, whatever its footer says", async (t) => {
  const f = await requestFixture(t, "Model: `codex/gpt-nope`");
  const getIssue = f.github.getIssue;
  f.github.getIssue = async () => ({
    ...((await getIssue(9)) as object),
    user: { login: "mallory" },
    author_association: "NONE",
  });
  assert.equal(await main(f.args, f.dependencies), 1);
  assert.match(
    String((await f.saved()).error),
    /issue #9 was written by mallory/u,
  );
  assert.equal(f.runners.length, 0);
  assert.equal(f.published.length, 0);
});

test("explore refuses a chosen model whose credential is missing, before model work", async (t) => {
  const f = await requestFixture(t, "Look.");
  f.args.splice(f.args.indexOf("--claude-token-file"), 2);
  assert.equal(await main(f.args, f.dependencies), 1);
  assert.match(
    String((await f.saved()).error),
    /requires --claude-token-file/u,
  );
  assert.equal(f.runners.length, 0);
  // Only a model refusal comments on the issue.
  assert.equal(f.published.length, 0);
});

test("explicit Explore flags skip the footer and the allowlist", async (t) => {
  const f = await requestFixture(t, "Model: `codex/gpt-nope`");
  f.args.splice(f.args.indexOf("--claude-token-file"), 2);
  f.args.push("--provider", "codex", "--model", "anything-at-all");
  assert.equal(await main(f.args, f.dependencies), 0);
  const { executionConfig } = await f.saved();
  assert.deepEqual(executionConfig.modelSelection, {
    provider: "codex",
    model: "anything-at-all",
  });
  assert.equal(executionConfig.modelSelectionSource, undefined);
});

test("explore publish reuses the saved selection after the footer changes", async (t) => {
  const f = await requestFixture(t, "Model: `codex/gpt-6.1-terra`");
  const create = f.github.createComment;
  f.github.createComment = async () => {
    throw new Error("GitHub unavailable");
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  const saved = await f.saved();
  f.github.createComment = create;
  const getIssue = f.github.getIssue;
  f.github.getIssue = async () => ({
    ...((await getIssue(9)) as object),
    body: "Model: `codex/gpt-nope`",
  });
  const publish = [...publishArgs(f, saved), ...CREDENTIALS];
  await assert.rejects(
    main([...publish, "--model", "replacement"], f.dependencies),
    /Conflicting --model/u,
  );
  assert.equal(await main(publish, f.dependencies), 0);
  assert.deepEqual(
    (await f.saved()).executionConfig.modelSelection,
    saved.executionConfig.modelSelection,
  );
  assert.match(f.published[0]!, /codex \/ gpt-6\.1-terra \(request footer\)/u);
});
