// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { nativeFixture } from "./sandcastle-runner-native-fixtures.ts";
import { task } from "./sandcastle-runner-fixtures.ts";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";

test("a completed attempt retains prompt evidence labeled with the form that exists", async () => {
  const { runner, context, evidence, cleanup } = await agentPhaseHarness(
    async () => ({
      stdout:
        '<factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result>',
      commits: [],
      iterations: [{}],
    }),
  );
  try {
    await runner.run("implementation", context);
    const prompt = evidence.find((item) => item.promptEvidence)?.promptEvidence;
    assert.equal(prompt.form, "template-and-arguments");
    assert.match(prompt.template, /\{\{request\}\}/);
    assert.equal(prompt.arguments.request, task.request);
    assert.match(prompt.nativeUnavailableReason, /session id/);
  } finally {
    await cleanup();
  }
});

test("a completed attempt references the native session record when it holds the task request", async () => {
  let sessionPath;
  const { runner, context, evidence, codexHome, cleanup } =
    await agentPhaseHarness(async ({ promptArgs }) => {
      await writeFile(
        sessionPath,
        `${JSON.stringify({ payload: { type: "message", role: "user", content: [{ type: "input_text", text: promptArgs.request }] } })}\n`,
      );
      return {
        stdout:
          '<factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result>',
        commits: [],
        iterations: [{ sessionId: "sess-9" }],
      };
    });
  // Sandcastle copies the turn's session under the task's Codex home, where the runner looks it up by its id.
  await mkdir(join(codexHome, "sessions"), { mode: 0o700 });
  sessionPath = join(codexHome, "sessions", "rollout-1-sess-9.jsonl");
  try {
    await runner.run("implementation", context);
    const prompt = evidence.find((item) => item.promptEvidence)?.promptEvidence;
    assert.deepEqual(prompt, {
      form: "native-session",
      sessionId: "sess-9",
      sessionPath,
      userInputIncludesRequest: true,
    });
  } finally {
    await cleanup();
  }
});

test("resolved identity is attributable optional metadata and never changes a successful verdict", async (t) => {
  for (const [name, records, expected] of [
    [
      "known",
      [{ type: "turn_context", payload: { model: "backend-2026" } }],
      "backend-2026",
    ],
    ["missing", [{ type: "usage", model: "advertised" }], null],
    [
      "conflicting",
      [
        { type: "turn_context", payload: { model: "one" } },
        { type: "turn_context", payload: { model: "two" } },
      ],
      null,
    ],
    ["malformed", [{ type: "turn_context", payload: { model: 4 } }], null],
    ["extractor failure", null, null],
  ])
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(name, async () => {
      const { runner, context, evidence, codexHome, cleanup } =
        await agentPhaseHarness(async () => ({
          stdout:
            '<factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result>',
          commits: [],
          iterations: [{ sessionId: "sess-identity" }],
        }));
      await mkdir(join(codexHome, "sessions"), { mode: 0o700 });
      const sessionPath = join(
        codexHome,
        "sessions",
        "rollout-1-sess-identity.jsonl",
      );
      // The extractor fails on a session record it finds but cannot read.
      if (!records) await writeFile(sessionPath, "", { mode: 0o000 });
      if (records)
        await writeFile(
          sessionPath,
          [
            {
              payload: {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: task.request }],
              },
            },
            ...records,
          ]
            .map(JSON.stringify)
            .join("\n"),
        );
      try {
        assert.equal(
          (await runner.run("implementation", context)).result,
          "question",
        );
        const item = evidence.find(
          (candidateItem) => candidateItem.returnedState === "available",
        );
        assert.deepEqual(item.modelSelection, {
          provider: "codex",
          model: "gpt-6-luna",
        });
        assert.equal(item.resolvedModel.model, expected);
        assert.equal(item.resolvedModel.status, expected ? "known" : "unknown");
        if (expected)
          assert.equal(item.resolvedModel.provenance.sessionPath, sessionPath);
      } finally {
        await cleanup();
      }
    });
});

test("an abrupt model failure reports prompt evidence as unavailable", async () => {
  const { runner, context, evidence, cleanup } = await agentPhaseHarness(
    async () => {
      throw new Error("model crashed");
    },
  );
  try {
    await assert.rejects(
      runner.run("implementation", context),
      /model crashed/,
    );
    const prompt = evidence.find((item) => item.promptEvidence)?.promptEvidence;
    assert.equal(prompt.form, "unavailable");
    assert.equal(prompt.template, undefined);
  } finally {
    await cleanup();
  }
});

test("Claude metadata stays unknown for missing, ambiguous or malformed native identity without repairing valid output", async (t) => {
  for (const models of [[], ["one", "two"], [7]])
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(JSON.stringify(models), async (subtest) => {
      withoutClaudeCodeTmpdir(subtest);
      const f = await nativeFixture();
      const tokenFile = join(f.root, "token");
      await writeFile(tokenFile, "fake-canary", { mode: 0o600 });
      let calls = 0;
      const harness = await agentPhaseHarness(
        async () => {
          calls++;
          return {
            stdout:
              '<factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result>',
            commits: [],
            iterations: [{ sessionId: "metadata" }],
            resume: () => assert.fail("metadata must never cause repair"),
          };
        },
        {
          modelSelection: { provider: "claude", model: "sonnet" },
          claudeTokenFile: tokenFile,
          codexHome: undefined,
        },
      );
      try {
        const directory = harness.runner.claudeSessionStorage.hostProjectsDir;
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(
          join(directory, "metadata.jsonl"),
          [
            { type: "user", message: { role: "user", content: task.request } },
            ...models.map((model) => ({
              type: "assistant",
              message: { model },
            })),
          ]
            .map(JSON.stringify)
            .join("\n"),
        );
        assert.equal(
          (await harness.runner.run("implementation", harness.context)).result,
          "question",
        );
        assert.equal(calls, 1);
        assert.equal(harness.evidence[0].resolvedModel.status, "unknown");
        assert.deepEqual(harness.evidence[0].modelSelection, {
          provider: "claude",
          model: "sonnet",
        });
      } finally {
        await harness.cleanup();
        await rm(f.root, { recursive: true, force: true });
      }
    });
});
