import assert from "node:assert/strict";
import test from "node:test";
import {
  induceMissingFirstResult,
  verifyExploreSmoke,
} from "./claude-acceptance.ts";

// Validator fixtures only: these do not establish actual Claude execution.
test("Explore acceptance refuses a structured result without same-session tool and repair evidence", () => {
  const selection = { provider: "claude", model: "sonnet" };
  const turn = {
    inducedMissingResult: true,
    nativeReturned: { stdout: "native" },
    returned: { stdout: "" },
    resultRead: { kind: "missing" },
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
    { evidence: [{ ...turn, inducedMissingResult: false }, turn] },
    { evidence: [{ ...turn, nativeReturned: undefined }, turn] },
    { evidence: [{ ...turn, resultRead: { kind: "valid" } }, turn] },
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
    inducedMissingResult: true,
    nativeReturned: { stdout: "native" },
    returned: { stdout: "" },
    resultRead: { kind: "missing" },
    modelSelection: { provider: "claude", model: "sonnet" },
    promptEvidence: { form: "native-session", sessionId: "one" },
  };
  const session: { type: string; message: { content: unknown } }[] = [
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
  (session.at(-1)!.message.content as { is_error: boolean }[])[0]!.is_error =
    false;
  assert.doesNotThrow(() => verifyExploreSmoke(input));
});

test("first return is altered once while native return and resume remain intact", async () => {
  const resume = async () => ({ stdout: "second" });
  const original = { stdout: "original", resume, commits: [] };
  const sandbox = { run: async () => original };
  const native = induceMissingFirstResult(sandbox);
  const first = await sandbox.run();
  assert.equal(first.stdout, "");
  assert.equal(native(), original);
  assert.equal(first.resume, resume);
  assert.equal((await first.resume()).stdout, "second");
  assert.equal((await sandbox.run()).stdout, "original");
});
