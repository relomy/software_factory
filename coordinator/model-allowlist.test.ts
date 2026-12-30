import assert from "node:assert/strict";
import { test } from "node:test";
import { allowedModelSelection, DEFAULT_MODELS } from "./model-allowlist.ts";

test("accepts each allowlisted entry as a provider and model", () => {
  for (const [value, provider, model] of [
    ["codex/gpt-6-luna", "codex", "gpt-6-luna"],
    ["codex/gpt-6.1-terra", "codex", "gpt-6.1-terra"],
    ["claude/claude-sonnet-5-5", "claude", "claude-sonnet-5-5"],
    ["claude/claude-sonnet-5-6", "claude", "claude-sonnet-5-6"],
  ] as const)
    assert.deepEqual(allowedModelSelection(value), { provider, model });
});

test("refuses any other value, naming it and the allowed entries", () => {
  for (const value of ["codex/gpt-nope", "claude/sonnet", "codex/gpt-6-luna "])
    assert.throws(() => allowedModelSelection(value), {
      message: `Model "${value}" is not allowed; allowed entries: codex/gpt-6-luna, codex/gpt-6.1-terra, claude/claude-sonnet-5-5, claude/claude-sonnet-5-6`,
    });
});

test("holds one allowlisted default per operation", () => {
  assert.deepEqual(DEFAULT_MODELS, {
    implement: "claude/claude-sonnet-5-6",
    explore: "claude/claude-sonnet-5-6",
    review: "claude/claude-sonnet-5-6",
    "update-branch": "claude/claude-sonnet-5-6",
  });
  for (const value of Object.values(DEFAULT_MODELS))
    assert.doesNotThrow(() => allowedModelSelection(value));
});
