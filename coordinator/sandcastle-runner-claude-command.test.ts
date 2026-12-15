// Pins the Claude print command for the agent the runner really builds for a phase turn, seen through the runner's
// `run`. Since Sandcastle 0.15 the prompt goes on stdin with no `-p -`; a change to the agent's options or to
// Sandcastle's command shows up here, not in a live run. The result schema flag is covered in
// sandcastle-runner-result-schema.test.ts.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";

type Agent = Parameters<ModelTurn>[0]["agent"] & {
  captureSessions: boolean;
  buildPrintCommand: (options: {
    prompt: string;
    dangerouslySkipPermissions: boolean;
    resumeSession?: string;
  }) => { command: string; stdin?: string };
};

const TOKEN = "not-a-real-token";
const COMMITTED = "9".repeat(40);
const PREFIX =
  "claude --print --verbose --permission-mode bypassPermissions --output-format stream-json --model 'sonnet'";
const SETTINGS = ` '--settings' '{"attribution":{"commit":"","pr":""}}'`;

// Runs an implementation phase as Claude and returns the agent its one turn received.
async function claudeTurnAgent(
  t: Parameters<typeof withoutClaudeCodeTmpdir>[0],
) {
  withoutClaudeCodeTmpdir(t);
  const directory = await mkdtemp(join(tmpdir(), "factory-token-test-"));
  const claudeTokenFile = join(directory, "token");
  await writeFile(claudeTokenFile, TOKEN, { mode: 0o600 });
  const seen: { agent?: Agent } = {};
  const harness = await agentPhaseHarness(
    async (options) => {
      seen.agent = options.agent as Agent;
      harness.sandbox.head = COMMITTED;
      return {
        stdout: JSON.stringify({
          report: {
            result: "implemented",
            summary: "Added the loader.",
            choices: null,
            prTitle: "feat: load",
            prSummary: "Change",
            prEvidence: "Before and after",
            prMergeDanger: "Door and scope",
          },
        }),
        commits: [{ sha: COMMITTED }],
      };
    },
    {
      model: "sonnet",
      modelSelection: { provider: "claude", model: "sonnet" },
      codexHome: undefined,
      claudeTokenFile,
    },
  );
  try {
    await harness.runner.run(
      "implementation",
      phaseContext(harness.head, { captureEvidence: async () => undefined }),
    );
    return { agent: seen.agent! };
  } finally {
    await harness.cleanup();
    await rm(directory, { recursive: true, force: true });
  }
}

test("the factory's Claude print command reads the prompt from stdin, without -p -", async (t) => {
  const { agent } = await claudeTurnAgent(t);
  const { command, stdin } = agent.buildPrintCommand({
    prompt: "PROMPT",
    dangerouslySkipPermissions: true,
  });
  assert.ok(command.startsWith(`${PREFIX}${SETTINGS}`), command);
  assert.equal(stdin, "PROMPT");
  assert.doesNotMatch(command, /(?:^|\s)-p(?:\s|$)/u);
});

test("a resumed factory Claude turn adds only --resume with the captured session id", async (t) => {
  const { agent } = await claudeTurnAgent(t);
  const first = agent.buildPrintCommand({
    prompt: "PROMPT",
    dangerouslySkipPermissions: true,
  }).command;
  const resumed = agent.buildPrintCommand({
    prompt: "PROMPT",
    dangerouslySkipPermissions: true,
    resumeSession: "sess-1",
  }).command;
  assert.ok(resumed.startsWith(`${PREFIX} --resume 'sess-1'${SETTINGS}`));
  assert.equal(resumed.replace(" --resume 'sess-1'", ""), first);
});

test("the factory's Claude agent captures sessions and carries the task temp directory and token only as provider env", async (t) => {
  const { agent } = await claudeTurnAgent(t);
  assert.equal(agent.captureSessions, true);
  const temp = agent.env!.TMPDIR!;
  assert.deepEqual(agent.env, {
    TMPDIR: temp,
    TMPPREFIX: `${temp}/zsh-`,
    CLAUDE_CODE_TMPDIR: temp,
    CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB: "0",
    CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
  });
});
