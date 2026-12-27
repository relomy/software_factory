// A tool the Claude agent denies must not be one a phase prompt asks for.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CLAUDE_DENIED_TOOLS } from "./sandcastle-runner.ts";

const PROMPTS = join(import.meta.dirname, "prompts");

test("no phase prompt names a tool the Claude agent denies", () => {
  const names = readdirSync(PROMPTS).filter((name) => name.endsWith(".md"));
  assert.notEqual(names.length, 0);
  for (const name of names) {
    const text = readFileSync(join(PROMPTS, name), "utf8");
    for (const tool of CLAUDE_DENIED_TOOLS) {
      // A tool is named as code (`Skill`) or called (the Skill tool, ToolName(...)); prose such as a "Workflow" heading is not.
      const named = new RegExp(
        `\`${tool}\`|\\b${tool} tool\\b|\\b${tool}\\(|"name"\\s*:\\s*"${tool}"`,
        "u",
      );
      assert.doesNotMatch(text, named, `${name} names denied tool ${tool}`);
    }
  }
});

test("the Claude agent denies subagents and tool search, and keeps the tools phases work with", () => {
  const denied = new Set<string>(CLAUDE_DENIED_TOOLS);
  for (const tool of ["Agent", "ToolSearch"])
    assert.equal(denied.has(tool), true, `${tool} is not denied`);
  for (const tool of ["Bash", "Read", "Edit", "Write", "StructuredOutput"])
    assert.equal(denied.has(tool), false, `${tool} is denied`);
});
