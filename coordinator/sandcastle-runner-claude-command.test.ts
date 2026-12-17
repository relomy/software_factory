// Pins the Claude print command for the agent the runner really builds for a phase turn, seen through the runner's
// `run`. Since Sandcastle 0.15 the prompt goes on stdin with no `-p -`; a change to the agent's options or to
// Sandcastle's command shows up here, not in a live run. The result schema flag is covered in
// sandcastle-runner-result-schema.test.ts, but the full commands are pinned here.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { phaseResultSchema } from "./result-schema.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";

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
const SETTINGS = ` '--settings' '{"attribution":{"commit":"","pr":""},"showThinkingSummaries":true}'`;
const TRIMMING = ` '--disable-slash-commands' '--disallowedTools' 'Skill,Workflow,ScheduleWakeup,ListAgents,ReportFindings'`;
// The implementation phase hands Claude its result schema inline, after the settings, on every turn.
const SCHEMA = ` '--json-schema' '${JSON.stringify(phaseResultSchema("implementation"))}'`;

// Runs an implementation phase as Claude and returns the agent its one turn received, with the agent temp directory
// the runner's own preflight probe ran with, which is a record of its own, not the agent's env.
async function claudeTurnAgent() {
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
            prSummary: "Change\n\n```text\nsave\n```",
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
    const probed = harness.execCommands
      .map((command) => command.match(/^TMPDIR='([^']*)' TMPPREFIX=/u)?.[1])
      .filter((found) => found !== undefined);
    return {
      agent: seen.agent!,
      runtimeDirectory: harness.runtimeDirectory,
      probed: [...new Set(probed)],
    };
  } finally {
    await harness.cleanup();
    await rm(directory, { recursive: true, force: true });
  }
}

// The three cases only read the one agent a single run produced, so they share that run.
describe("the factory's Claude agent", () => {
  let run: Awaited<ReturnType<typeof claudeTurnAgent>>;
  const previousTmpdir = process.env.CLAUDE_CODE_TMPDIR;
  before(async () => {
    // As `withoutClaudeCodeTmpdir`, which needs a test context, for a hook that outlives one test.
    delete process.env.CLAUDE_CODE_TMPDIR;
    run = await claudeTurnAgent();
  });
  after(() => {
    if (previousTmpdir === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
    else process.env.CLAUDE_CODE_TMPDIR = previousTmpdir;
  });

  test("print command reads the prompt from stdin, without -p -", () => {
    const { command, stdin } = run.agent.buildPrintCommand({
      prompt: "PROMPT",
      dangerouslySkipPermissions: true,
    });
    assert.equal(command, `${PREFIX}${SETTINGS}${TRIMMING}${SCHEMA}`);
    assert.equal(stdin, "PROMPT");
    assert.doesNotMatch(command, /(?:^|\s)-p(?:\s|$)/u);
  });

  test("a resumed turn adds only --resume with the captured session id", () => {
    const { command } = run.agent.buildPrintCommand({
      prompt: "PROMPT",
      dangerouslySkipPermissions: true,
      resumeSession: "sess-1",
    });
    assert.equal(
      command,
      `${PREFIX} --resume 'sess-1'${SETTINGS}${TRIMMING}${SCHEMA}`,
    );
  });

  test("captures sessions and carries the task temp directory and token only as provider env", () => {
    assert.equal(run.agent.captureSessions, true);
    // The preflight probe ran in one `agent-` directory beneath the runtime mount's `tmp`: the task temp directory.
    assert.equal(run.probed.length, 1);
    const temp = run.probed[0]!;
    assert.equal(
      temp.startsWith(`${run.runtimeDirectory}/tmp/agent-`),
      true,
      temp,
    );
    assert.deepEqual(run.agent.env, {
      TMPDIR: temp,
      TMPPREFIX: `${temp}/zsh-`,
      CLAUDE_CODE_TMPDIR: temp,
      CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB: "0",
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
    });
  });
});
