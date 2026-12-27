// A phase prompt must not ask for a tool the Claude agent does not start with.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CLAUDE_TOOLS } from "./sandcastle-runner.ts";

const PROMPTS = join(import.meta.dirname, "prompts");

// Claude Code tool names a prompt could ask for. A tool a newer CLI adds is not known here until it is listed.
const KNOWN_TOOLS = [
  ...["Agent", "AskUserQuestion", "Bash", "CronCreate", "CronDelete"],
  ...["CronList", "Edit", "EnterPlanMode", "EnterWorktree", "ExitPlanMode"],
  ...["ExitWorktree", "Glob", "Grep", "LSP", "ListAgents", "McpTaskCheck"],
  ...["Monitor", "NotebookEdit", "PushNotification", "Read", "RemoteTrigger"],
  ...["ReportFindings", "SavePlugin", "ScheduleWakeup", "SendMessage"],
  ...["Skill", "Task", "TaskStop", "ToolSearch", "WebFetch", "WebSearch"],
  ...["Workflow", "Write"],
];

test("no phase prompt names a tool outside the Claude agent's allowlist", () => {
  const allowed = new Set<string>(CLAUDE_TOOLS);
  const outside = KNOWN_TOOLS.filter((tool) => !allowed.has(tool));
  const names = readdirSync(PROMPTS).filter((name) => name.endsWith(".md"));
  assert.notEqual(names.length, 0);
  for (const name of names) {
    const text = readFileSync(join(PROMPTS, name), "utf8");
    for (const tool of outside) {
      // A tool is named as code (`Skill`) or called (the Skill tool, ToolName(...)); prose such as a "Workflow" heading is not.
      const named = new RegExp(
        `\`${tool}\`|\\b${tool} tool\\b|\\b${tool}\\(|"name"\\s*:\\s*"${tool}"`,
        "u",
      );
      assert.doesNotMatch(
        text,
        named,
        `${name} names unavailable tool ${tool}`,
      );
    }
  }
});
