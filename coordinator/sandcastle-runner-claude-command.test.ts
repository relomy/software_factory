// Pins the Claude print command for the agent the factory really builds (`factoryClaudeAgent`, used by every phase
// turn). Since Sandcastle 0.15 the prompt goes on stdin with no `-p -`; a change to the options in claude-agent.ts or to
// Sandcastle's command shows up here, not in a live run.
import assert from "node:assert/strict";
import test from "node:test";
import { factoryClaudeAgent } from "./sandcastle-runner/claude-agent.ts";

const TOKEN = "not-a-real-token";
const agent = factoryClaudeAgent(
  "sonnet",
  { hostProjectsDir: "/host/projects" },
  "/task/tmp",
  TOKEN,
);
const build = (resumeSession?: string) =>
  agent.buildPrintCommand({
    prompt: "PROMPT",
    dangerouslySkipPermissions: true,
    resumeSession,
  });

test("the factory's Claude print command reads the prompt from stdin, without -p -", () => {
  const { command, stdin } = build();
  assert.equal(
    command,
    'claude --print --verbose --permission-mode bypassPermissions --output-format stream-json --model \'sonnet\' \'--settings\' \'{"attribution":{"commit":"","pr":""}}\'',
  );
  assert.equal(stdin, "PROMPT");
  assert.doesNotMatch(command, /(?:^|\s)-p(?:\s|$)/u);
});

test("a resumed factory Claude turn adds only --resume with the captured session id", () => {
  assert.equal(
    build("sess-1").command,
    'claude --print --verbose --permission-mode bypassPermissions --output-format stream-json --model \'sonnet\' --resume \'sess-1\' \'--settings\' \'{"attribution":{"commit":"","pr":""}}\'',
  );
});

test("the factory's Claude agent captures sessions and carries the task temp directory and token only as provider env", () => {
  assert.equal(agent.captureSessions, true);
  assert.deepEqual(agent.env, {
    TMPDIR: "/task/tmp",
    TMPPREFIX: "/task/tmp/zsh-",
    CLAUDE_CODE_TMPDIR: "/task/tmp",
    CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB: "0",
    CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
  });
});

const SCHEMA = { type: "object", properties: { report: { type: "object" } } };
const enforcedAgent = factoryClaudeAgent(
  "sonnet",
  { hostProjectsDir: "/host/projects" },
  "/task/tmp",
  TOKEN,
  SCHEMA,
);

test("an agent given a result schema passes it inline as --json-schema on the first turn and on the resumed one", () => {
  const flag = ` '--json-schema' '{"type":"object","properties":{"report":{"type":"object"}}}'`;
  const first = enforcedAgent.buildPrintCommand({
    prompt: "PROMPT",
    dangerouslySkipPermissions: true,
  });
  assert.equal(
    first.command,
    `claude --print --verbose --permission-mode bypassPermissions --output-format stream-json --model 'sonnet' '--settings' '{"attribution":{"commit":"","pr":""}}'${flag}`,
  );
  const resumed = enforcedAgent.buildPrintCommand({
    prompt: "AGAIN",
    dangerouslySkipPermissions: true,
    resumeSession: "sess-1",
  });
  assert.equal(
    resumed.command,
    `claude --print --verbose --permission-mode bypassPermissions --output-format stream-json --model 'sonnet' --resume 'sess-1' '--settings' '{"attribution":{"commit":"","pr":""}}'${flag}`,
  );
});
