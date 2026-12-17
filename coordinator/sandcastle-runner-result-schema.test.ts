// Every model turn of a phase hands the provider the phase's result schema, on the first turn and on the resumed one,
// through the agent options Sandcastle builds the provider command from: Claude inline as `--json-schema`, Codex as
// `--output-schema <file>` with the file beside the agent's TMPDIR. A schema-valid result is read as the same result a
// `<factory-result>` block with that content gives.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { phaseResultSchema } from "./result-schema.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";

type Agent = Parameters<ModelTurn>[0]["agent"] & {
  buildPrintCommand: (options: {
    prompt: string;
    dangerouslySkipPermissions: boolean;
    resumeSession?: string;
  }) => { command: string };
};

const COMMITTED = "9".repeat(40);
const IMPLEMENTED = {
  result: "implemented",
  summary: "Added the loader.",
  choices: null,
  prTitle: "feat: load",
  prSummary: "Change\n\n```text\nsave\n```",
  prEvidence: "Before and after",
  prMergeDanger: "Door and scope",
};
const block = (value: unknown) =>
  `<factory-result>${JSON.stringify(value)}</factory-result>`;

// The schema a command names, and for Codex the file it names it by.
interface SchemaSeen {
  file?: string;
  schema: unknown;
}

// The `--json-schema` or `--output-schema` argument of a command, as the schema it names.
async function schemaOf(command: string): Promise<SchemaSeen> {
  const inline = command.match(/ '--json-schema' '(.*)'$/u)?.[1];
  if (inline !== undefined) return { schema: JSON.parse(inline) as unknown };
  const file = command.match(/ '--output-schema' '([^']*)'(?: -)?$/u)?.[1];
  assert.ok(file, `no schema flag in: ${command}`);
  return { file, schema: JSON.parse(await readFile(file, "utf8")) as unknown };
}

// Runs a phase whose first turn has no result, so the runner resumes it once, and returns what each turn's agent saw.
async function run({
  phase,
  claude,
  first,
  resumed,
}: {
  phase: "implementation" | "review" | "correction";
  claude: boolean;
  first: string;
  resumed: string;
}) {
  const commands: string[] = [];
  const files: SchemaSeen[] = [];
  const tokenDirectory = await mkdtemp(join(tmpdir(), "factory-token-test-"));
  const seen: { agent?: Agent } = {};
  const harness = await agentPhaseHarness(
    async (options) => {
      const agent = options.agent as Agent;
      seen.agent = agent;
      const command = agent.buildPrintCommand({
        prompt: "P",
        dangerouslySkipPermissions: true,
      }).command;
      commands.push(command);
      files.push(await schemaOf(command));
      harness.sandbox.head = COMMITTED;
      return {
        stdout: first,
        commits: [{ sha: COMMITTED }],
        iterations: [{ sessionId: "sess-1" }],
        resume: async () => {
          // The resumed command is built by Sandcastle from this same agent, with the session id added.
          const resume = agent.buildPrintCommand({
            prompt: "P",
            dangerouslySkipPermissions: true,
            resumeSession: "sess-1",
          }).command;
          commands.push(resume);
          files.push(await schemaOf(resume));
          return { stdout: resumed, commits: [] };
        },
      };
    },
    claude ? await claudeRunner(tokenDirectory) : {},
  );
  try {
    const result = (await harness.runner.run(
      phase,
      phaseContext(harness.head, { captureEvidence: async () => undefined }),
    )) as { result: string };
    return { result, commands, files, agent: seen.agent!, harness };
  } finally {
    await harness.cleanup();
    await rm(tokenDirectory, { recursive: true, force: true });
  }
}

// The runner options that make the harness a Claude run: a selection, no Codex home and a private token file.
async function claudeRunner(directory: string) {
  const claudeTokenFile = join(directory, "token");
  await writeFile(claudeTokenFile, "fake-canary", { mode: 0o600 });
  return {
    model: "sonnet",
    modelSelection: { provider: "claude", model: "sonnet" },
    codexHome: undefined,
    claudeTokenFile,
  };
}

const claudeOptions = async (
  t: Parameters<typeof withoutClaudeCodeTmpdir>[0],
) => {
  withoutClaudeCodeTmpdir(t);
};

for (const phase of ["implementation", "review", "correction"] as const) {
  const report =
    phase === "review"
      ? {
          result: "reviewed",
          summary: "Spec",
          details: "All",
          prSummary: null,
          prEvidence: null,
          prMergeDanger: null,
        }
      : IMPLEMENTED;

  test(`Codex ${phase}: the schema file is passed on the first turn and on the resumed one, and the resumed result is read`, async () => {
    const { result, commands, files, agent } = await run({
      phase,
      claude: false,
      first: "I will move on to the fixes next.",
      resumed: JSON.stringify({ report }),
    });
    assert.equal(commands.length, 2);
    const expected = phaseResultSchema(phase);
    for (const found of files) {
      assert.deepEqual(found.schema, expected);
      // Beside the agent's TMPDIR, the task-owned directory the sandbox can read.
      assert.ok(found.file!.startsWith(`${agent.env!.TMPDIR}/`), found.file);
    }
    assert.equal(files[0]!.file, files[1]!.file);
    assert.equal(result.result, report.result);
  });

  test(`${phase}: a schema-valid result gives the same phase result as the <factory-result> block with that content`, async () => {
    const withoutNulls = Object.fromEntries(
      Object.entries(report).filter(([, value]) => value !== null),
    );
    const fromSchema = await run({
      phase,
      claude: false,
      first: JSON.stringify({ report }),
      resumed: "unused",
    });
    const fromBlock = await run({
      phase,
      claude: false,
      first: block(withoutNulls),
      resumed: "unused",
    });
    // Each run has its own scratch repository, so the head a review records as reviewed differs between them.
    const withoutReviewedHead = (read: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(read).filter(([name]) => name !== "reviewedHead"),
      );
    assert.deepEqual(
      withoutReviewedHead(fromSchema.result as Record<string, unknown>),
      withoutReviewedHead(fromBlock.result as Record<string, unknown>),
    );
    // No Continuation was needed: only the first turn's command was built.
    assert.equal(fromSchema.commands.length, 1);
  });

  test(`Claude ${phase}: the schema is passed inline on the first turn and on the resumed one`, async (t) => {
    await claudeOptions(t);
    const { result, commands, files } = await run({
      phase,
      claude: true,
      first: "I will move on to the fixes next.",
      resumed: JSON.stringify({ report }),
    });
    assert.equal(commands.length, 2);
    for (const found of files)
      assert.deepEqual(found.schema, phaseResultSchema(phase));
    assert.match(
      commands[1]!,
      / --resume 'sess-1' '--settings' '[^']*' '--disable-slash-commands' '--disallowedTools' '[^']*' '--json-schema' /u,
    );
    assert.equal(result.result, report.result);
  });
}
