// The sandbox probe ignores Sandcastle's own default `CLAUDE_CODE_TMPDIR` and nothing else. The host-ambient check and
// the `.sandcastle/.env` check still refuse it, since a configured value there is an operator override.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertNoApiKeysInSandcastleEnv } from "./provider-credentials.ts";
import { checkHostInputs } from "./sandcastle-runner/host-input-checks.ts";
import { checkOpenedWorkspace } from "./sandcastle-runner/workspace-checks.ts";

// Runs the probe command in a shell whose environment is exactly `env`, as the sandbox's `exec` would.
const workspaceWith = (env: Record<string, string>) => ({
  readHead: async () => "head",
  readWorkingTreeStatus: async () => "",
  exec: async (command: string) => ({
    stdout: execFileSync("/bin/sh", ["-c", command], {
      env: { PATH: process.env.PATH!, ...env },
      encoding: "utf8",
    }),
  }),
  close: async () => undefined,
});
const expectation = {
  signal: undefined,
  expectedHead: "head",
  reopened: false,
  setupCommands: 0,
};

test("the sandbox probe accepts Sandcastle's default CLAUDE_CODE_TMPDIR", async () => {
  await checkOpenedWorkspace(
    workspaceWith({ CLAUDE_CODE_TMPDIR: "/private/sandbox/tmp" }),
    expectation,
  );
});

for (const name of [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB",
])
  test(`the sandbox probe still refuses ${name}, even beside CLAUDE_CODE_TMPDIR`, async () => {
    await assert.rejects(
      checkOpenedWorkspace(
        workspaceWith({ [name]: "x", CLAUDE_CODE_TMPDIR: "/t" }),
        expectation,
      ),
      /disallowed provider configuration/u,
    );
  });

test("the host-ambient check still refuses CLAUDE_CODE_TMPDIR for a Claude run", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-ambient-"));
  const previous = process.env.CLAUDE_CODE_TMPDIR;
  process.env.CLAUDE_CODE_TMPDIR = "/somewhere";
  try {
    await assert.rejects(
      checkHostInputs({
        runRepository: undefined,
        sourceRepositoryPath: root,
        codexHome: undefined,
        modelSelection: { provider: "claude" },
        diagnosticsDirectory: join(root, "d"),
        cacheDirectory: join(root, "c"),
        runtimeDirectory: join(root, "r"),
        claudeSessionStorage: { hostProjectsDir: join(root, "p") },
      }),
      /Remove ambient provider credentials\/overrides before running: .*CLAUDE_CODE_TMPDIR/u,
    );
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
    else process.env.CLAUDE_CODE_TMPDIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("the .sandcastle/.env check still refuses CLAUDE_CODE_TMPDIR", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-envfile-"));
  try {
    await mkdir(join(root, ".sandcastle"));
    await writeFile(
      join(root, ".sandcastle", ".env"),
      "CLAUDE_CODE_TMPDIR=/somewhere\n",
    );
    await assert.rejects(
      assertNoApiKeysInSandcastleEnv(root),
      /Remove provider credentials\/overrides from \.sandcastle\/\.env before running: CLAUDE_CODE_TMPDIR/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
