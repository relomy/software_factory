import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  commitFile,
  factoryJson,
  reviewPrEnvironment,
  runCli,
  withRoot,
  writeTask,
} from "./cli-config-fixtures.ts";
import type { PhaseContext, RunnerArguments } from "./cli-config-fixtures.ts";
import { readJson, valueAt } from "../scripts/test-support/json-reader.ts";

test("model commands reject unknown providers, omitted models and fixture providers without invocation", () =>
  withRoot(async ({ root, repository, stateDir }) => {
    const head = await commitFile(
      repository,
      ".factory.json",
      '{"checks":["true"]}',
      "seed",
    );
    const taskPath = await writeTask(root, {
      id: "invalid-selection",
      request: "Investigate",
      input: { head },
    });
    for (const [flags, error] of [
      [
        ["--runner", "sandcastle", "--provider", "unknown", "--model", "alias"],
        /Unknown provider/,
      ],
      [["--runner", "sandcastle"], /explicit --model/],
      [["--provider", "codex"], /requires the sandcastle runner/],
      [["--runner", "sandcastle", "--provider", "claude"], /explicit --model/],
      [["--claude-token-file", "/private/token"], /requires.*claude/],
      [
        [
          "--runner",
          "sandcastle",
          "--provider",
          "codex",
          "--model",
          "alias",
          "--claude-token-file",
          "/private/token",
        ],
        /requires.*claude/,
      ],
      [
        [
          "--runner",
          "sandcastle",
          "--model",
          "alias",
          "--provider",
          "claude",
          "--codex-home",
          "/private/codex",
        ],
        /requires.*codex/,
      ],
    ] as [string[], RegExp][])
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        runCli(
          [
            "run",
            "--task",
            taskPath,
            "--repo",
            repository,
            "--state-dir",
            stateDir,
            ...flags,
          ],
          {
            createPhaseRunner: () =>
              assert.fail("invalid selection invoked a runner"),
          },
        ),
        error,
      );
  }));

for (const provider of ["codex", "claude"])
  test(`${provider}: an alias is persisted before invocation and exposed in phase context`, () =>
    withRoot(async ({ root, repository, stateDir }) => {
      const head = await commitFile(
        repository,
        ".factory.json",
        '{"checks":["true"]}',
        "seed",
      );
      const taskPath = await writeTask(root, {
        id: "selection",
        request: "Investigate",
        input: { head },
      });
      const selection = { provider, model: "latest-alias" };
      const code = await runCli(
        [
          "run",
          "--task",
          taskPath,
          "--repo",
          repository,
          "--state-dir",
          stateDir,
          "--runner",
          "sandcastle",
          "--model",
          "latest-alias",
          ...(provider === "claude"
            ? [
                "--provider",
                provider,
                "--claude-token-file",
                "/private/auth-input",
              ]
            : []),
        ],
        {
          createPhaseRunner: async (options: RunnerArguments[0]) => {
            assert.deepEqual(options.modelSelection, selection);
            return {
              async run(phase: string, context: PhaseContext) {
                assert.equal(phase, "implementation");
                const saved = readJson(
                  await readFile(join(stateDir, "selection.json"), "utf8"),
                );
                assert.deepEqual(
                  valueAt(saved, "executionConfig", "modelSelection"),
                  selection,
                );
                assert.equal(
                  JSON.stringify(saved).includes("/private/auth-input"),
                  false,
                );
                assert.deepEqual(context.modelSelection, selection);
                return { result: "question", questions: ["Which behavior?"] };
              },
            };
          },
        },
      );
      assert.equal(code, 3);
    }));

for (const provider of ["codex", "claude"])
  test(`${provider}: fresh PR-head review resolves its own selection and retains it through review`, () =>
    reviewPrEnvironment(
      async ({ args, createWriters, stateDir, prHead }) => {
        const selection = { provider, model: "review-alias" };
        const phases: string[] = [];
        const code = await runCli(
          [
            ...args,
            "--runner",
            "sandcastle",
            "--provider",
            provider,
            "--model",
            "review-alias",
          ],
          {
            createWriters,
            async createPhaseRunner(options: RunnerArguments[0]) {
              assert.deepEqual(options.modelSelection, selection);
              return {
                async run(phase: string, context: PhaseContext) {
                  phases.push(phase);
                  if (phase === "checks") return { result: "passed" };
                  assert.deepEqual(context.modelSelection, selection);
                  assert.equal(context.currentHead, prHead);
                  return {
                    result: "question",
                    questions: ["Review decision?"],
                  };
                },
              };
            },
          },
        );
        assert.equal(code, 3);
        assert.deepEqual(phases, ["checks", "review"]);
        const saved = readJson(
          await readFile(join(stateDir, "review-7.json"), "utf8"),
        );
        assert.deepEqual(
          valueAt(saved, "executionConfig", "modelSelection"),
          selection,
        );
      },
      { baseConfig: factoryJson({ checks: ["base-check"] }) },
    ));
