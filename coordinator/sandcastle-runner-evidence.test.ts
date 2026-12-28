// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { agentPhaseHarness, PROVIDERS } from "./agent-phase-harness.ts";
import {
  claudeAssistantText,
  claudeSessionUserText,
} from "./provider-stream-fixtures.ts";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import { allowedModelSelection, DEFAULT_MODELS } from "./model-allowlist.ts";
import { task } from "./sandcastle-runner-fixtures.ts";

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
    const prompt = evidence
      .filter(isRecord)
      .find((item) => item.promptEvidence)?.promptEvidence;
    assert.ok(isRecord(prompt));
    assert.equal(prompt.form, "template-and-arguments");
    assert.ok(typeof prompt.template === "string");
    assert.match(prompt.template, /\{\{request\}\}/);
    assert.ok(isRecord(prompt.arguments));
    assert.equal(prompt.arguments.request, task.request);
    assert.ok(typeof prompt.nativeUnavailableReason === "string");
    assert.match(prompt.nativeUnavailableReason, /session id/);
  } finally {
    await cleanup();
  }
});

// Each provider keeps its session files in its own storage and shape: Codex's rollout under the sessions directory,
// Claude's transcript in a project directory named by the session id.
for (const provider of PROVIDERS) {
  test(`${provider}: a completed attempt references the native session record when it holds the task request`, async () => {
    let sessionPath!: string;
    const { runner, context, evidence, cleanup } = await agentPhaseHarness(
      async ({ promptArgs }) => {
        assert.ok(promptArgs.request);
        await mkdir(dirname(sessionPath), { recursive: true, mode: 0o700 });
        await writeFile(
          sessionPath,
          provider === "codex"
            ? `${JSON.stringify({ payload: { type: "message", role: "user", content: [{ type: "input_text", text: promptArgs.request }] } })}\n`
            : `${claudeSessionUserText(promptArgs.request)}\n`,
        );
        return {
          stdout:
            '<factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result>',
          commits: [],
          iterations: [{ sessionId: "sess-9" }],
        };
      },
      { provider },
    );
    // Sandcastle copies the turn's session under the task's session storage, where the runner looks it up by its id.
    sessionPath =
      provider === "codex"
        ? join(
            runner.codexSessionStorage.hostSessionsDir,
            "rollout-1-sess-9.jsonl",
          )
        : join(
            runner.claudeSessionStorage.hostProjectsDir,
            "project",
            "sess-9.jsonl",
          );
    try {
      await runner.run("implementation", context);
      const prompt = evidence
        .filter(isRecord)
        .find((item) => item.promptEvidence)?.promptEvidence;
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
}

test("Codex: resolved identity is attributable optional metadata and never changes a successful verdict", async (t) => {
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
  ] satisfies [string, object[] | null, string | null][])
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(name, async () => {
      const { runner, context, evidence, codexHome, cleanup } =
        await agentPhaseHarness(
          async () => ({
            stdout:
              '<factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result>',
            commits: [],
            iterations: [{ sessionId: "sess-identity" }],
          }),
          { provider: "codex" },
        );
      assert.ok(codexHome);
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
            .map((record) => JSON.stringify(record))
            .join("\n"),
        );
      try {
        const outcome = await runner.run("implementation", context);
        assert.ok(isRecord(outcome));
        assert.equal(outcome.result, "question");
        const item = evidence
          .filter(isRecord)
          .find((candidateItem) => candidateItem.returnedState === "available");
        assert.ok(item);
        assert.deepEqual(item.modelSelection, {
          provider: "codex",
          model: "gpt-6-luna",
        });
        assert.ok(isRecord(item.resolvedModel));
        assert.equal(item.resolvedModel.model, expected);
        assert.equal(item.resolvedModel.status, expected ? "known" : "unknown");
        if (expected) {
          assert.ok(isRecord(item.resolvedModel.provenance));
          assert.equal(item.resolvedModel.provenance.sessionPath, sessionPath);
        }
      } finally {
        await cleanup();
      }
    });
});

// The failure text depends on the provider: Codex's error reaches the caller as it is, Claude's is a fixed message.
for (const provider of PROVIDERS) {
  test(`${provider}: an abrupt model failure reports prompt evidence as unavailable`, async () => {
    const { runner, context, evidence, cleanup } = await agentPhaseHarness(
      async () => {
        throw new Error("model crashed");
      },
      { provider },
    );
    try {
      await assert.rejects(
        runner.run("implementation", context),
        provider === "codex" ? /model crashed/ : /Claude invocation failed/,
      );
      const prompt = evidence
        .filter(isRecord)
        .find((item) => item.promptEvidence)?.promptEvidence;
      assert.ok(isRecord(prompt));
      assert.equal(prompt.form, "unavailable");
      assert.equal(prompt.template, undefined);
    } finally {
      await cleanup();
    }
  });
}

test("Claude metadata stays unknown for missing, ambiguous or malformed native identity without repairing valid output", async (t) => {
  for (const models of [[], ["one", "two"], [7]] satisfies (
    | string
    | number
  )[][])
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(JSON.stringify(models), async () => {
      let calls = 0;
      const harness = await agentPhaseHarness(async () => {
        calls++;
        return {
          stdout:
            '<factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result>',
          commits: [],
          iterations: [{ sessionId: "metadata" }],
          resume: () => assert.fail("metadata must never cause repair"),
        };
      });
      try {
        const directory = join(
          harness.runner.claudeSessionStorage.hostProjectsDir,
          "project",
        );
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(
          join(directory, "metadata.jsonl"),
          [
            claudeSessionUserText(task.request),
            ...models.map((model) => claudeAssistantText("done", { model })),
          ].join("\n"),
        );
        const outcome = await harness.runner.run(
          "implementation",
          harness.context,
        );
        assert.ok(isRecord(outcome));
        assert.equal(outcome.result, "question");
        assert.equal(calls, 1);
        const [first] = harness.evidence.filter(isRecord);
        assert.ok(first);
        assert.ok(isRecord(first.resolvedModel));
        assert.equal(first.resolvedModel.status, "unknown");
        assert.deepEqual(
          first.modelSelection,
          allowedModelSelection(DEFAULT_MODELS.review),
        );
      } finally {
        await harness.cleanup();
      }
    });
});
