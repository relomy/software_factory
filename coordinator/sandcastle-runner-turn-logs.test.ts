// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { block, IMPLEMENTED } from "./sandcastle-runner-turn-fixtures.ts";

for (const [name, stdout, accepted] of [
  [
    "accepted literal delimiter",
    block(
      JSON.stringify({
        result: "implemented",
        summary: "literal </factory-result>",
      }),
    ),
    true,
  ],
  ["invalid shape", block(JSON.stringify({ result: "unknown" })), false],
  ["malformed", block("{broken"), false],
  ["missing", "no result", false],
])
  test(`log presentation preserves raw warnings for ${name}`, async () => {
    const warning =
      "Run complete: reached 1 iteration(s) without completion signal.\n";
    const raw =
      warning +
      "model quoted the warning above\nother warning\nReached max iterations (1).\n" +
      warning;
    let rawPath!: string;
    const h = await agentPhaseHarness(async (options) => {
      rawPath = options.logging.path;
      assert.equal(options.completionSignal, undefined);
      await writeFile(rawPath, raw);
      // An implementation must commit.
      h.sandbox.head = "9".repeat(40);
      return { stdout, commits: [{ sha: "9".repeat(40) }], iterations: [] };
    });
    try {
      const result = h.runner.run("implementation", h.context);
      if (accepted) await result;
      else await assert.rejects(result);
      assert.equal(await readFile(rawPath, "utf8"), raw);
      assert.equal((await stat(rawPath)).mode & 0o777, 0o600);
      assert.equal(
        await readFile(rawPath.replace(/\.raw\.log$/, ".log"), "utf8"),
        accepted ? raw.slice(0, -warning.length) : raw,
      );
    } finally {
      await h.cleanup();
    }
  });

for (const resumed of [false, true]) {
  test(`guard failure retains native warning (resumed: ${resumed})`, async () => {
    const raw =
      "Run complete: reached 1 iteration(s) without completion signal.\n";
    const paths: string[] = [];
    const h = await agentPhaseHarness(
      async (options) => {
        paths.push(options.logging.path);
        await writeFile(options.logging.path, raw);
        return {
          stdout: resumed ? "no block" : IMPLEMENTED,
          commits: [],
          iterations: [],
          resume: async (
            _prompt: string,
            callOptions: { logging: { path: string } },
          ) => {
            paths.push(callOptions.logging.path);
            await writeFile(callOptions.logging.path, raw);
            return { stdout: IMPLEMENTED, commits: [], iterations: [] };
          },
        };
      },
      {
        // A guard that rejects the phase once the model's turns are over.
        openSourceGitGuard: async () => ({
          readOnlyMounts: [],
          sandboxEnv: {},
          around: async (work) => {
            await work();
            throw new Error("source git guard rejected");
          },
        }),
      },
    );
    try {
      await assert.rejects(
        h.runner.run("implementation", h.context),
        /source git guard rejected/,
      );
      assert.equal(paths.length, resumed ? 2 : 1);
      for (const path of paths) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        assert.equal(await readFile(path, "utf8"), raw, "raw");
        assert.equal(
          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          await readFile(path.replace(/\.raw\.log$/, ".log"), "utf8"),
          raw,
        );
      }
    } finally {
      await h.cleanup();
    }
  });
}
