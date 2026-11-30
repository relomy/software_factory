// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { sandboxExecAvailable } from "./test-capabilities.mjs";
import { SandcastlePhaseRunner } from "./sandcastle-runner.mjs";
import { nativeFixture } from "./sandcastle-runner-native-fixtures.mjs";

test(
  "setup and model commands receive the operator setting and exclude ambient GitHub credentials",
  { skip: process.platform !== "darwin" || !sandboxExecAvailable() },
  async (t) => {
    const { root, source, codexHome, head } = await nativeFixture();
    const previous = process.env.FACTORY_WRITER_TOKEN;
    process.env.FACTORY_WRITER_TOKEN = "fixture-writer";
    t.after(async () => {
      if (previous === undefined) delete process.env.FACTORY_WRITER_TOKEN;
      else process.env.FACTORY_WRITER_TOKEN = previous;
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(join(source, ".sandcastle"));
    await writeFile(
      join(source, ".sandcastle", ".env"),
      "OPERATOR_SETTING=fixture-setting\n"
    );
    const verifyEnvironment =
      'test "$OPERATOR_SETTING" = fixture-setting && test -z "$FACTORY_WRITER_TOKEN" && ! git config --get-urlmatch http.extraHeader https://github.com/example/fixture.git';
    const runner = new SandcastlePhaseRunner({
      task: { id: "setup-env", request: "fixture", input: { head } },
      repositoryPath: source,
      branch: "factory/setup-env",
      model: "none",
      codexHome,
      checks: ["true"],
      setup: [verifyEnvironment],
      diagnosticsDirectory: join(root, "diagnostics"),
      cacheDirectory: join(root, "cache"),
      runtimeDirectory: join(root, "runtime"),
    });
    try {
      await runner.open();
      const sandbox = runner.sandbox as {
        exec(command: string): Promise<{ exitCode: number }>;
      };
      assert.equal((await sandbox.exec(verifyEnvironment)).exitCode, 0);
    } finally {
      await runner.close();
    }
  }
);
