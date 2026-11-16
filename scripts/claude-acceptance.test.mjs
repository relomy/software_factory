import assert from "node:assert/strict";
import test from "node:test";
import { verifyExploreSmoke } from "./claude-acceptance.mjs";

// Validator fixtures only: these do not establish actual Claude execution.
test("Explore acceptance refuses a structured result without same-session tool and repair evidence", () => {
  const selection = { provider: "claude", model: "sonnet" };
  const turn = {
    modelSelection: selection,
    promptEvidence: { form: "native-session", sessionId: "one" },
  };
  const input = {
    result: { result: "complete" },
    selection,
    evidence: [turn, turn],
    session: [
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "tool-one", name: "Bash" }],
        },
      },
      { type: "user", message: { content: "You ended without a result" } },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-one",
              content: "native-shell-ok",
            },
          ],
        },
      },
    ],
  };
  assert.doesNotThrow(() => verifyExploreSmoke(input));
  for (const changed of [
    { evidence: [turn] },
    {
      evidence: [
        turn,
        {
          ...turn,
          promptEvidence: { form: "native-session", sessionId: "other" },
        },
      ],
    },
    {
      evidence: [
        turn,
        { ...turn, modelSelection: { provider: "codex", model: "other" } },
      ],
    },
    { session: [] },
    { session: input.session.filter((entry) => entry.type !== "assistant") },
    { result: { result: "question" } },
  ])
    assert.throws(() => verifyExploreSmoke({ ...input, ...changed }));
});

test("an attempted Bash call without a successful matching tool result cannot pass acceptance", () => {
  const turn = {
    modelSelection: { provider: "claude", model: "sonnet" },
    promptEvidence: { form: "native-session", sessionId: "one" },
  };
  const session = [
    {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "tool-one", name: "Bash" }],
      },
    },
    { type: "user", message: { content: "You ended without a result" } },
  ];
  const input = {
    result: { result: "complete" },
    selection: turn.modelSelection,
    evidence: [turn, turn],
    session,
  };
  assert.throws(() => verifyExploreSmoke(input));
  session.push({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "tool-one",
          content: "native-shell-ok",
          is_error: true,
        },
      ],
    },
  });
  assert.throws(() => verifyExploreSmoke(input));
  session.at(-1).message.content[0].is_error = false;
  assert.doesNotThrow(() => verifyExploreSmoke(input));
});
