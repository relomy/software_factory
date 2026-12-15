// The sandbox probe ignores Sandcastle's own default `CLAUDE_CODE_TMPDIR` and nothing else. The host-ambient check and
// the `.sandcastle/.env` check still refuse it, since a configured value there is an operator override. Each case runs
// a phase through the runner's `run`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { phaseContext, resultBlock } from "./sandcastle-runner-fakes.ts";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";

const turn = async () => ({
  stdout: resultBlock({ result: "question", questions: ["Which?"] }),
  commits: [],
  iterations: [],
});

// A harness whose sandbox runs the environment probe in a shell whose environment is exactly `env`, as the sandbox's
// `exec` would, instead of answering it from `providerKeys`. `probes.count` is how many times the probe ran, so a case
// that relies on it can show the probe was reached rather than pass because nothing matched.
async function harnessWithSandboxEnv(
  env: Record<string, string>,
  extra: Parameters<typeof agentPhaseHarness>[1] = {},
) {
  const harness = await agentPhaseHarness(turn, extra);
  const probes = { count: 0 };
  const answered = harness.sandbox.exec.bind(harness.sandbox);
  harness.sandbox.exec = async (command, options) => {
    if (!command.startsWith("node -e "))
      return await answered(command, options);
    probes.count += 1;
    return {
      exitCode: 0,
      stderr: "",
      stdout: execFileSync("/bin/sh", ["-c", command], {
        env: { PATH: process.env.PATH!, ...env },
        encoding: "utf8",
      }),
    };
  };
  return { harness, probes };
}

const runPhase = (harness: Awaited<ReturnType<typeof agentPhaseHarness>>) =>
  harness.runner.run("implementation", phaseContext(harness.head, {}));

test("the sandbox probe accepts Sandcastle's default CLAUDE_CODE_TMPDIR", async () => {
  const { harness, probes } = await harnessWithSandboxEnv({
    CLAUDE_CODE_TMPDIR: "/private/sandbox/tmp",
  });
  try {
    await runPhase(harness);
    assert.equal(probes.count, 1);
  } finally {
    await harness.cleanup();
  }
});

for (const name of [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB",
])
  test(`the sandbox probe still refuses ${name}, even beside CLAUDE_CODE_TMPDIR`, async () => {
    const { harness, probes } = await harnessWithSandboxEnv({
      [name]: "x",
      CLAUDE_CODE_TMPDIR: "/t",
    });
    try {
      await assert.rejects(
        runPhase(harness),
        /disallowed provider configuration/u,
      );
      assert.equal(probes.count, 1);
    } finally {
      await harness.cleanup();
    }
  });

test("the host-ambient check still refuses CLAUDE_CODE_TMPDIR for a Claude run", async () => {
  const previous = process.env.CLAUDE_CODE_TMPDIR;
  process.env.CLAUDE_CODE_TMPDIR = "/somewhere";
  const directory = await mkdtemp(join(tmpdir(), "factory-token-test-"));
  const claudeTokenFile = join(directory, "token");
  await writeFile(claudeTokenFile, "fake-canary", { mode: 0o600 });
  const harness = await agentPhaseHarness(turn, {
    modelSelection: { provider: "claude", model: "sonnet" },
    codexHome: undefined,
    claudeTokenFile,
  });
  try {
    await assert.rejects(
      runPhase(harness),
      /Remove ambient provider credentials\/overrides before running: .*CLAUDE_CODE_TMPDIR/u,
    );
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
    else process.env.CLAUDE_CODE_TMPDIR = previous;
    await harness.cleanup();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the .sandcastle/.env check still refuses CLAUDE_CODE_TMPDIR", async (t) => {
  withoutClaudeCodeTmpdir(t);
  const harness = await agentPhaseHarness(turn);
  try {
    const source = harness.runner.sourceRepositoryPath;
    await mkdir(join(source, ".sandcastle"));
    await writeFile(
      join(source, ".sandcastle", ".env"),
      "CLAUDE_CODE_TMPDIR=/somewhere\n",
    );
    await assert.rejects(
      runPhase(harness),
      /Remove provider credentials\/overrides from \.sandcastle\/\.env before running: CLAUDE_CODE_TMPDIR/u,
    );
  } finally {
    await harness.cleanup();
  }
});
