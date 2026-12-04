// Pins the Claude print command Sandcastle 0.18.0 builds for the options the factory passes (agent-turns.ts). Since 0.15
// the prompt goes on stdin with no `-p -`; a Sandcastle upgrade that changes the command shows up here, not in a live run.
import assert from "node:assert/strict";
import test from "node:test";
import { claudeCode } from "@ai-hero/sandcastle";

const agent = claudeCode("sonnet", {
  captureSessions: true,
  permissionMode: "bypassPermissions",
  env: { CLAUDE_CODE_TMPDIR: "/t" },
});
const build = (resumeSession?: string) =>
  agent.buildPrintCommand({
    prompt: "PROMPT",
    dangerouslySkipPermissions: true,
    resumeSession,
  });

test("the Claude print command reads the prompt from stdin, without -p -", () => {
  const { command, stdin } = build();
  assert.equal(
    command,
    "claude --print --verbose --permission-mode bypassPermissions --output-format stream-json --model 'sonnet'"
  );
  assert.equal(stdin, "PROMPT");
  assert.doesNotMatch(command, /(?:^|\s)-p(?:\s|$)/u);
});

test("a resumed Claude turn adds only --resume with the captured session id", () => {
  assert.equal(build("sess-1").command, `${build().command} --resume 'sess-1'`);
});

test("the Claude agent keeps session capture and carries the provider env", () => {
  assert.equal(agent.captureSessions, true);
  assert.deepEqual(agent.env, { CLAUDE_CODE_TMPDIR: "/t" });
});
