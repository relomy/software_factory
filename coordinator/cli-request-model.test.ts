// The model of a `run --issue` or `review --pr` request: explicit flags, then the issue's provenance footer, then the
// operation's default; an entry that cannot be used refuses the request before any model work.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  commitFile,
  exists,
  runCli,
  unusedWriters,
  withRoot,
  type MainDeps,
  type RunnerArguments,
} from "./cli-config-fixtures.ts";
import {
  reviewRecords,
  runCli as runReview,
  withReviewRequest,
} from "./review-request-fixture.ts";
import { issueFetcher } from "./issue-fetcher.ts";
import {
  ALLOWLIST,
  allowedModelSelection,
  DEFAULT_MODELS,
} from "./model-allowlist.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const ALLOWED = ALLOWLIST.map((entry) => `\`${entry}\``).join(", ");

// The credential flags the factory workflow passes: both, whatever model the request gets.
const CREDENTIALS = [
  "--codex-home",
  "/private/codex-home",
  "--claude-token-file",
  "/private/token",
];

interface IssueRun {
  args: (...extra: string[]) => string[];
  dependencies: (body: string) => NonNullable<MainDeps>;
  /** What each created runner was given. */
  runners: RunnerArguments[0][];
  comments: string[];
  stateDir: string;
  saved: () => Promise<SavedRun>;
}

interface SavedRun {
  executionConfig: Record<string, unknown>;
  report?: { body?: string };
}

const savedRun = async (path: string) =>
  JSON.parse(await readFile(path, "utf8")) as SavedRun;

const withIssueRun = (body: (run: IssueRun) => Promise<void>) =>
  withRoot(async ({ repository, stateDir }) => {
    await commitFile(
      repository,
      ".factory.json",
      '{"checks":["true"]}',
      "seed",
    );
    git(
      repository,
      "remote",
      "add",
      "origin",
      "https://github.com/owner/repo.git",
    );
    const runners: RunnerArguments[0][] = [];
    const comments: string[] = [];
    const tracker = {
      lockConversation: async () => "locked" as const,
      listComments: async () =>
        comments.map((text, id) => ({ id, body: text })),
      createComment: async (_issue: number, text: string) => {
        comments.push(text);
        return { id: comments.length };
      },
    };
    await body({
      runners,
      comments,
      stateDir,
      args: (...extra) => [
        "run",
        "--issue",
        "7",
        "--repo",
        repository,
        "--state-dir",
        stateDir,
        "--runner",
        "sandcastle",
        ...CREDENTIALS,
        ...extra,
      ],
      dependencies: (issueBody) => ({
        fetchIssue: async () => ({ title: "Task", body: issueBody }),
        createWriters: async () => ({
          identity: { mode: "gh-fallback", login: "operator" } as const,
          tracker,
          publication: { git: {}, tracker },
          report: { local: true },
        }),
        createPhaseRunner: async (options: RunnerArguments[0]) => {
          runners.push(structuredClone(options));
          return {
            run: async () => ({
              result: "question",
              questions: ["Which behavior?"],
            }),
          };
        },
      }),
      saved: async () =>
        savedRun(join(stateDir, "github-owner-repo-issue-7-dry.json")),
    });
  });

for (const [name, issueBody, selection, source] of [
  [
    "a footer entry",
    "Fix it.\n\nModel: `codex/gpt-6.1-terra`",
    { provider: "codex", model: "gpt-6.1-terra" },
    "request footer",
  ],
  [
    "no footer",
    "Fix it.",
    allowedModelSelection(DEFAULT_MODELS.implement),
    "default for implement",
  ],
] as const)
  test(`run --issue with ${name} saves ${selection.model} and its source, and reports both`, () =>
    withIssueRun(async ({ args, dependencies, runners, saved }) => {
      assert.equal(
        await runCli(args("--no-writers"), dependencies(issueBody)),
        3,
      );
      const state = await saved();
      assert.deepEqual(state.executionConfig.modelSelection, selection);
      assert.equal(state.executionConfig.modelSelectionSource, source);
      assert.deepEqual(runners[0]!.modelSelection, selection);
      assert.ok(
        state.report?.body?.includes(
          `Requested model: ${selection.provider} / ${selection.model} (${source})\n`,
        ),
        state.report?.body,
      );
      // The runner gets the chosen provider's credential and not the other.
      assert.equal(
        runners[0]!.codexHome,
        selection.provider === "codex" ? "/private/codex-home" : undefined,
      );
      assert.equal(
        runners[0]!.claudeTokenFile,
        selection.provider === "claude" ? "/private/token" : undefined,
      );
    }));

test("explicit flags win over the footer and skip the allowlist", () =>
  withIssueRun(async ({ args, runners, dependencies, saved }) => {
    const code = await runCli(
      [
        ...args("--no-writers").filter(
          (arg) => !["--claude-token-file", "/private/token"].includes(arg),
        ),
        "--provider",
        "codex",
        "--model",
        "anything-at-all",
      ],
      dependencies("Model: `codex/gpt-nope`"),
    );
    assert.equal(code, 3);
    const selection = { provider: "codex", model: "anything-at-all" };
    assert.deepEqual(runners[0]!.modelSelection, selection);
    const state = await saved();
    assert.deepEqual(state.executionConfig.modelSelection, selection);
    assert.equal(state.executionConfig.modelSelectionSource, undefined);
    assert.match(
      state.report!.body!,
      /Requested model: codex \/ anything-at-all\n/u,
    );
  }));

for (const [name, issueBody, reason] of [
  [
    "an unlisted model",
    "Model: `codex/gpt-nope`",
    "Model `codex/gpt-nope` is not allowed.",
  ],
  [
    "an unlisted claude model",
    "Model: `claude/claude-opus-5-5`",
    "Model `claude/claude-opus-5-5` is not allowed.",
  ],
  [
    "a duplicate entry",
    "Model: `codex/gpt-6-luna` · Model: `codex/gpt-6-luna`",
    "Duplicate Model: entry in the provenance footer; the footer is malformed.",
  ],
  [
    "a malformed entry",
    "Model: sonnet",
    "Malformed Model: entry in the provenance footer; expected Model: `provider/model`.",
  ],
  [
    "a value with spaces",
    "Model: `codex/gpt nope`",
    "The `Model:` value is malformed.",
  ],
  [
    "a value with no provider",
    "Model: `sonnet`",
    "The `Model:` value is malformed.",
  ],
  [
    "a value over the length bound",
    `Model: \`codex/${"x".repeat(80)}\``,
    "The `Model:` value is malformed.",
  ],
] as const)
  test(`run --issue refuses ${name} before model work, with one issue comment`, () =>
    withIssueRun(
      async ({ args, dependencies, runners, comments, stateDir }) => {
        // A repeated request does not stack the comment.
        for (let request = 0; request < 2; request += 1)
          // oxlint-disable-next-line eslint/no-await-in-loop -- The second request reads the first one's comment.
          await assert.rejects(
            runCli(args(), dependencies(issueBody)),
            (error) => (error as Error).message.startsWith(reason),
          );
        assert.equal(runners.length, 0);
        assert.equal(await exists(stateDir), false);
        assert.equal(comments.length, 1);
        assert.match(comments[0]!, /^<!-- software-factory-request-refusal:/u);
        assert.ok(
          comments[0]!.includes("Refusal: `model-not-allowed`\n"),
          comments[0],
        );
        assert.ok(
          comments[0]!.includes(
            `Reason: ${reason} Allowed entries: ${ALLOWED}.\n`,
          ),
          comments[0],
        );
        if (reason.includes("value is malformed"))
          assert.doesNotMatch(comments[0]!, /gpt nope|sonnet`|xxxx/u);
      },
    ));

test("a refused --no-writers run writes no comment", () =>
  withIssueRun(async ({ args, dependencies, runners }) => {
    await assert.rejects(
      runCli(args("--no-writers"), {
        ...dependencies("Model: `codex/gpt-nope`"),
        createWriters: unusedWriters,
      }),
      /not allowed/u,
    );
    assert.equal(runners.length, 0);
  }));

test("an untrusted author's Model: entry selects nothing; the request is refused for its author", () =>
  withIssueRun(async ({ args, dependencies, runners, comments }) => {
    // The production issue reader, whose author check runs before the body is returned.
    const fetchIssue = issueFetcher(
      async (ghArgs) =>
        ghArgs.includes("--paginate")
          ? "[[]]"
          : JSON.stringify({
              title: "Task",
              body: "Model: `codex/gpt-nope`",
              user: { login: "mallory" },
              author_association: "NONE",
            }),
      { trust: async () => ({}) },
    );
    await assert.rejects(
      runCli(args(), { ...dependencies("unused"), fetchIssue }),
      /issue #7 was written by mallory/u,
    );
    assert.equal(runners.length, 0);
    assert.equal(comments.length, 0);
  }));

for (const [flag, issueBody] of [
  ["--codex-home", "Model: `codex/gpt-6-luna`"],
  ["--claude-token-file", "Fix it."],
] as const)
  test(`a chosen model without its ${flag} is refused before model work`, () =>
    withIssueRun(async ({ args, dependencies, runners }) => {
      const all = args("--no-writers");
      all.splice(all.indexOf(flag), 2);
      await assert.rejects(
        runCli(all, dependencies(issueBody)),
        new RegExp(`requires ${flag}`, "u"),
      );
      assert.equal(runners.length, 0);
    }));

test("review --pr takes its own default and ignores the source issue's footer", () =>
  withReviewRequest({}, async ({ repository, deps, canonical }) => {
    const given: RunnerArguments[0][] = [];
    const out = await runReview(
      [
        "review",
        "--pr",
        "7",
        "--repo",
        repository,
        "--runner",
        "sandcastle",
        ...CREDENTIALS,
      ],
      {
        ...deps,
        fetchIssue: async () => ({
          title: "Source issue",
          body: "Model: `codex/gpt-6.1-terra`",
        }),
        createPhaseRunner: async (options: RunnerArguments[0]) => {
          given.push(structuredClone(options));
          return {
            run: async () => ({ result: "failed", findings: ["red"] }),
          };
        },
      },
    );
    assert.equal(out.thrown, undefined);
    const selection = allowedModelSelection(DEFAULT_MODELS.review);
    assert.deepEqual(given[0]?.modelSelection, selection);
    const [name] = await reviewRecords(canonical);
    const saved = await savedRun(join(canonical, name!));
    assert.deepEqual(saved.executionConfig.modelSelection, selection);
    assert.equal(
      saved.executionConfig.modelSelectionSource,
      "default for review",
    );
  }));
