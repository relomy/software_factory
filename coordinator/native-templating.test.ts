// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createSandbox } from "@ai-hero/sandcastle";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

// Model-free validation of Sandcastle 0.14.0 promptFile + promptArgs: a fake agent
// provider writes the prompt it receives to a file, so we can see exactly what a
// model would be given.
async function runNative(template: string, promptArgs: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), "factory-native-template-"));
  try {
    const repo = createScratchRepo(join(dir, "repo"));
    execFileSync("git", [
      "-C",
      repo,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    ]);
    const promptFile = join(dir, "prompt.md");
    await writeFile(promptFile, template);
    const received = join(dir, "received.txt");
    const globalConfig = join(dir, "global.gitconfig");
    await writeFile(globalConfig, "", { mode: 0o600 });
    const agent = {
      name: "fake",
      env: {},
      captureSessions: false,
      buildPrintCommand: ({ prompt }: { prompt: string }) => ({
        command: `cat > '${received}'`,
        stdin: prompt,
      }),
      parseStreamLine: () => [],
    };
    const sandbox = await createSandbox({
      branch: "native-test",
      cwd: repo,
      // Sandcastle's readiness hook writes safe.directory globally. Keep that
      // write inside this fixture, even when the caller disables global config.
      sandbox: noSandbox({ env: { GIT_CONFIG_GLOBAL: globalConfig } }),
    });
    try {
      await sandbox.run({ agent, promptFile, promptArgs, maxIterations: 1 });
    } finally {
      await sandbox.close();
    }
    return { prompt: await readFile(received, "utf8"), dir };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

test("promptArgs fill {{name}} placeholders once and are never expanded or executed", async () => {
  const pwned = join(tmpdir(), `factory-native-pwned-${process.pid}`);
  const hostile = [
    "{{other}}",
    "!`touch " + pwned + "`",
    "$(touch " + pwned + ") `touch " + pwned + "` ${HOME} $&",
    "{{ other }} \u0001 !\u0001`touch " + pwned + "`",
  ].join("\n");
  const { prompt, dir } = await runNative(
    "Head: {{head}}\n<req>\n{{request}}\n</req>\nTemplate: !`printf EXPANDED`\n",
    {
      head: "abc",
      request: hostile,
      other: "SHOULD-NOT-APPEAR",
    },
  );
  try {
    assert.match(prompt, /^Head: abc\n<req>\n/u);
    // Template-authored shell blocks are expanded by Sandcastle; argument text is not.
    assert.match(prompt, /Template: EXPANDED/u);
    assert.ok(
      prompt.includes("{{other}}\n!`touch "),
      "placeholder and shell syntax in args stay literal",
    );
    assert.ok(prompt.includes("$(touch "));
    assert.ok(prompt.includes("${HOME} $&"));
    assert.ok(prompt.includes("{{ other }}"));
    assert.ok(!prompt.includes("SHOULD-NOT-APPEAR"));
    assert.equal(
      existsSync(pwned),
      false,
      "argument shell syntax must never be executed",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(pwned, { force: true });
  }
});

test("a placeholder with no matching argument fails instead of rendering empty", async () => {
  await assert.rejects(runNative("{{missing}}", { present: "x" }), /missing/u);
});

test("native templating works with unattended global Git configuration", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync(
    process.execPath,
    [
      "--test",
      "--test-reporter=tap",
      "--test-name-pattern=^promptArgs fill",
      fileURLToPath(import.meta.url),
    ],
    {
      env: {
        ...env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "/usr/bin/false",
      },
      stdio: "pipe",
      encoding: "utf8",
    },
  );
  assert.match(output, /^# pass 1$/mu);
});
