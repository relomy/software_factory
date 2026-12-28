// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { asRecord } from "./sandcastle-runner-fakes.ts";
import { nativeSandboxOptions } from "./native-sandbox-options.ts";
import {
  nativeFixture,
  nativeRunner,
  setupSandbox,
} from "./sandcastle-runner-native-fixtures.ts";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";

test("Claude Explore uses invocation-local subscription auth without Codex mounts", async () => {
  const harness = await agentPhaseHarness(
    async (options) => {
      const { env } = options.agent;
      assert.ok(env);
      assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, harness.claudeToken);
      assert.equal(env.CLAUDE_CODE_TMPDIR, env.TMPDIR);
      assert.equal(env.CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB, "0");
      assert.equal(options.agent.name, "claude-code");
      return {
        stdout: `<factory-result>${JSON.stringify({ result: "complete", summary: "done", ...Object.fromEntries(["question", "reproduction", "findings", "competingExplanations", "solutions", "nextAction", "limitations", "conclusion", "baseline", "missingEvidence", "verdictReason"].map((key) => [key, "fixture"])), verdict: "easy-call", keyPoints: ["fixture"], experiments: [] })}</factory-result>`,
        commits: [],
      };
    },
    { exploration: true, checks: [] },
  );
  try {
    const result = await harness.runner.run("exploration", harness.context);
    assert.equal(asRecord(result).summary, "done");
    const options = nativeSandboxOptions({
      cacheDirectory: "/cache",
      runtimeDirectory: "/runtime",
    });
    assert.equal(Object.hasOwn(options.env, "CODEX_HOME"), false);
    assert.equal(
      options.mounts.some(
        (mount) => !mount.hostPath || mount.hostPath === "/tmp",
      ),
      false,
    );
  } finally {
    await harness.cleanup();
  }
});

for (const phase of ["implementation", "review", "correction"])
  test(`Claude ${phase} native auth/quota/model/transport failures never forward native error text`, async () => {
    const harness = await agentPhaseHarness(async () => {
      throw new Error(
        `invalid auth ${harness.claudeToken} reset at invented time`,
      );
    });
    try {
      await assert.rejects(
        harness.runner.run(phase, harness.context),
        (error: Error) => {
          assert.doesNotMatch(error.message, /not-a-real-token|reset at/);
          assert.match(error.message, /Claude invocation failed/);
          return true;
        },
      );
    } finally {
      await harness.cleanup();
    }
  });

test("Claude refuses ambient and dotenv subscription/auth routes before opening a sandbox", async (t) => {
  withoutClaudeCodeTmpdir(t);
  const f = await nativeFixture();
  const runner = () =>
    nativeRunner(
      f,
      () => assert.fail("must refuse before sandbox creation"),
      [],
    );
  const previous = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  try {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "fake-ambient-canary";
    await assert.rejects(
      runner().open(undefined, f.head),
      /Remove ambient provider/,
    );
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    await mkdir(join(f.source, ".sandcastle"));
    for (const key of [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_CODE_USE_VERTEX",
      "ANTHROPIC_CUSTOM_HEADERS",
      "ANTHROPIC_FOUNDRY_API_KEY",
      "ANTHROPIC_FOUNDRY_BASE_URL",
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(
        join(f.source, ".sandcastle", ".env"),
        `${key}=fake-canary\n`,
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        runner().open(undefined, f.head),
        /Remove provider credentials\/overrides/,
      );
    }
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = previous;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("Claude refuses missing, shared, symlinked and repository token input before setup", async () => {
  const f = await nativeFixture();
  try {
    const file = join(f.root, "token");
    const run = (claudeTokenFile: string | undefined) =>
      nativeRunner(
        f,
        () => assert.fail("private auth input must be validated before setup"),
        [],
        { claudeTokenFile },
      ).run("implementation", {
        currentHead: f.head,
        observation: () => {},
        recordSourceGitNotes: () => {},
      });
    await assert.rejects(run(undefined), /--claude-token-file/);
    await assert.rejects(run(f.root), /owner-only/);
    await writeFile(file, "fake-canary", { mode: 0o644 });
    await chmod(file, 0o644);
    await assert.rejects(run(file), /owner-only/);
    await chmod(file, 0o600);
    const link = join(f.root, "token-link");
    await symlink(file, link);
    await assert.rejects(run(link), /symlinks are refused/);
    await chmod(f.source, 0o700);
    const inRepo = join(f.source, "token");
    await writeFile(inRepo, "fake-canary", { mode: 0o600 });
    await assert.rejects(run(inRepo), /outside repositories/);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("Codex preserves its sandbox preflight without requiring unrelated host provider exports to be removed", async () => {
  const f = await nativeFixture();
  const previous = process.env.ANTHROPIC_API_KEY;
  const runner = nativeRunner(f, async () => setupSandbox(f), [], {
    provider: "codex",
  });
  try {
    process.env.ANTHROPIC_API_KEY = "fake-unrelated-host-canary";
    await runner.open(undefined, f.head);
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous;
    await runner.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("model invocation refuses a phase selection different from its requested identity", async () => {
  let invoked = false;
  const { runner, context, cleanup } = await agentPhaseHarness(async () => {
    invoked = true;
  });
  try {
    await assert.rejects(
      runner.run("implementation", {
        ...context,
        modelSelection: { provider: "codex", model: "replacement" },
      }),
      /selection.*match/i,
    );
    assert.equal(invoked, false);
  } finally {
    await cleanup();
  }
});
