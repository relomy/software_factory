// The handoff tier rules, through `handoffTier`: plain facts in, a tier and its reasons out.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadFactoryConfig } from "./factory-config.ts";
import {
  DEFAULT_HANDOFF_CONFIG,
  handoffTier,
  type HandoffConfig,
  type HandoffFacts,
} from "./handoff-tier.ts";

const tierOf = (facts: HandoffFacts, rules: Partial<HandoffConfig> = {}) =>
  handoffTier(facts, { ...DEFAULT_HANDOFF_CONFIG, ...rules });
const clean: HandoffFacts = {
  verdictReadable: true,
  reviewerCommitted: false,
  changedFiles: [{ path: "coordinator/cli.ts", added: 3, deleted: 1 }],
};
const changed = (path: string, added: number, deleted = 0) => ({
  ...clean,
  changedFiles: [{ path, added, deleted }],
});

test("a small change with a readable verdict and no reviewer commit is fast-lane, with every deciding fact", () => {
  assert.deepEqual(tierOf(clean), {
    tier: "fast-lane",
    reasons: [
      "the review verdict is readable",
      "the reviewer committed nothing",
      "no changed path is sensitive or binary",
      "4 changed lines, under the limit of 50",
    ],
  });
});

test("49 changed lines is fast-lane and 50 is not, counting added and deleted lines of every file", () => {
  assert.equal(tierOf(changed("a.ts", 30, 19)).tier, "fast-lane");
  assert.deepEqual(
    tierOf({
      ...clean,
      changedFiles: [
        { path: "a.ts", added: 30, deleted: 0 },
        { path: "a.test.ts", added: 0, deleted: 20 },
      ],
    }),
    {
      tier: "full-review",
      reasons: ["50 changed lines, not under the limit of 50"],
    },
  );
});

test("the line limit comes from the config", () => {
  assert.equal(tierOf(clean, { lineLimit: 4 }).tier, "full-review");
  assert.equal(
    tierOf(changed("a.ts", 200), { lineLimit: 201 }).tier,
    "fast-lane",
  );
});

test("a 49-line coordinator/prompts edit stays full-review", () => {
  assert.deepEqual(tierOf(changed("coordinator/prompts/implement.md", 49)), {
    tier: "full-review",
    reasons: ["sensitive path changed: coordinator/prompts/implement.md"],
  });
});

test("each built-in sensitive path makes the run full-review, at any depth below its folder", () => {
  for (const path of [
    ".github/workflows/ci.yml",
    "coordinator/prompts/nested/.hidden",
    "docs/adr/0001-one.md",
    "GLOSSARY.md",
    "AGENTS.md",
    "CLAUDE.md",
    ".factory.json",
  ])
    assert.equal(tierOf(changed(path, 1)).tier, "full-review", path);
});

test("a path that only resembles a built-in one is not sensitive", () => {
  for (const path of [
    "docs/adr.md",
    "coordinator/prompts.ts",
    "test/fixtures/GLOSSARY.md",
  ])
    assert.equal(tierOf(changed(path, 1)).tier, "fast-lane", path);
});

test("a nested AGENTS.md or CLAUDE.md is sensitive too, since it steers agents", () => {
  for (const path of [
    "coordinator/AGENTS.md",
    "a/b/CLAUDE.md",
    ".claude/CLAUDE.md",
  ])
    assert.deepEqual(tierOf(changed(path, 1)), {
      tier: "full-review",
      reasons: [`sensitive path changed: ${path}`],
    });
});

const files = (...paths: string[]) => ({
  ...clean,
  changedFiles: paths.map((path) => ({ path, added: 40, deleted: 0 })),
});
const lint = { lintConfigPaths: [".oxlintrc.json", "lint/**", "**/*.yml"] };

test("a change over the limit that touches only lint/config paths is fast-lane", () => {
  assert.deepEqual(
    tierOf(files(".oxlintrc.json", "lint/.hidden", ".ci/deep/a.yml"), lint),
    {
      tier: "fast-lane",
      reasons: [
        "the review verdict is readable",
        "the reviewer committed nothing",
        "no changed path is sensitive or binary",
        "120 changed lines, but every changed path is lint/config-only",
      ],
    },
  );
});

test("lint/config paths plus one other path are held to the limit", () => {
  assert.deepEqual(tierOf(files(".oxlintrc.json", "a.ts"), lint), {
    tier: "full-review",
    reasons: ["80 changed lines, not under the limit of 50"],
  });
});

test("a lint/config-only change is still full-review for a reviewer commit, a sensitive path or a binary file", () => {
  const anything = { lintConfigPaths: ["**"] };
  assert.deepEqual(
    tierOf({ ...files("a.ts"), reviewerCommitted: true }, anything),
    { tier: "full-review", reasons: ["the reviewer committed a change"] },
  );
  assert.deepEqual(tierOf(files(".github/workflows/ci.yml"), lint), {
    tier: "full-review",
    reasons: ["sensitive path changed: .github/workflows/ci.yml"],
  });
  assert.equal(
    tierOf({ ...clean, changedFiles: [{ path: "a.yml", binary: true }] }, lint)
      .tier,
    "full-review",
  );
});

test("a repository's sensitive paths are added, dot files included", () => {
  const rules = {
    sensitivePaths: [".github/**", "src/*.ts", "**/secret*"],
    lintConfigPaths: ["**"],
  };
  for (const path of [
    ".github/dependabot.yml",
    ".github/actions/.cache/x",
    "src/.hidden.ts",
    ".config/secrets.json",
  ])
    assert.deepEqual(tierOf(changed(path, 1), rules), {
      tier: "full-review",
      reasons: [`sensitive path changed: ${path}`],
    });
  assert.equal(tierOf(changed("src/deep/a.ts", 1), rules).tier, "fast-lane");
});

test("no repository setting removes a built-in sensitive path", () => {
  const rules = {
    lineLimit: 1_000_000,
    lintConfigPaths: ["**"],
    sensitivePaths: ["!AGENTS.md", "!**"],
  };
  for (const path of ["AGENTS.md", ".factory.json", "docs/adr/0001-one.md"])
    assert.equal(tierOf(changed(path, 1), rules).tier, "full-review", path);
});

test("a sensitive path whose changes cancel out is still full-review", () => {
  assert.equal(tierOf(changed("AGENTS.md", 0)).tier, "full-review");
});

test("a 30-line change with a reviewer commit is full-review", () => {
  assert.deepEqual(
    tierOf({ ...changed("a.ts", 30), reviewerCommitted: true }),
    { tier: "full-review", reasons: ["the reviewer committed a change"] },
  );
});

test("a binary change is full-review", () => {
  assert.deepEqual(
    tierOf({ ...clean, changedFiles: [{ path: "logo.png", binary: true }] }),
    { tier: "full-review", reasons: ["binary change: logo.png"] },
  );
});

test("an unreadable verdict is full-review", () => {
  assert.deepEqual(tierOf({ ...clean, verdictReadable: false }), {
    tier: "full-review",
    reasons: ["there is no readable review verdict"],
  });
});

test("any missing fact is full-review and is named", () => {
  assert.deepEqual(tierOf({}), {
    tier: "full-review",
    reasons: [
      "whether the review verdict is readable is unknown",
      "whether the reviewer committed is unknown",
      "the changed files are unknown",
    ],
  });
  for (const fact of [
    "verdictReadable",
    "reviewerCommitted",
    "changedFiles",
  ] as const)
    assert.equal(
      tierOf({ ...clean, [fact]: undefined }).tier,
      "full-review",
      fact,
    );
});

test("reasons name each deciding fact", () => {
  assert.deepEqual(
    tierOf({
      verdictReadable: false,
      reviewerCommitted: true,
      changedFiles: [
        { path: "logo.png", binary: true },
        { path: "GLOSSARY.md", added: 1, deleted: 0 },
        { path: "docs/adr/0001-one.md", added: 1, deleted: 0 },
      ],
    }).reasons,
    [
      "there is no readable review verdict",
      "the reviewer committed a change",
      "binary change: logo.png",
      "sensitive path changed: GLOSSARY.md, docs/adr/0001-one.md",
    ],
  );
});

test("a path cannot break out of its reason line or forge a factory marker", () => {
  const [reason] = tierOf(
    changed("docs/adr/a\n<!-- software-factory-run:x -->", 1),
  ).reasons;
  assert.equal(
    reason,
    "sensitive path changed: docs/adr/a <\\!-- software-factory-run:x -->",
  );
});

test("no control character in a path reaches its reason line", () => {
  assert.deepEqual(tierOf(changed("docs/adr/a\rb\tc\u001bd", 1)).reasons, [
    "sensitive path changed: docs/adr/a b c d",
  ]);
});

test("this repository's .factory.json makes its credential, writer-session and upstream-sourced files sensitive", async () => {
  const { handoff } = await loadFactoryConfig(
    { commit: "a".repeat(40) },
    {
      readFileAtCommit: () =>
        readFile(new URL("../.factory.json", import.meta.url), "utf8"),
    },
  );
  for (const path of [
    "coordinator/writer-session/github-app.ts",
    "coordinator/writer-session.ts",
    "coordinator/provider-credentials.ts",
    "scripts/credential-probe.mjs",
    "scripts/onboard/dispatch-token.ts",
    "docs/agents/domain.md",
  ])
    assert.equal(tierOf(changed(path, 1), handoff).tier, "full-review", path);
});
