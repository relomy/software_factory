import assert from "node:assert/strict";
import test from "node:test";
import {
  induceMissingFirstResult,
  parsePackageVersion,
  parseSessionEntries,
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

test("a session record is read line by line and a line that is not an object is refused", () => {
  assert.deepEqual(
    parseSessionEntries(
      '{"type":"user","message":{"content":"hi"}}\n\n{"type":"assistant"}\n',
    ),
    [{ type: "user", message: { content: "hi" } }, { type: "assistant" }],
  );
  for (const line of ["null", "7", '"text"', "[]"])
    assert.throws(() => parseSessionEntries(line), {
      name: "AssertionError",
      message: /session record object required/,
    });
  assert.throws(() => parseSessionEntries("{"), SyntaxError);
});

test("the package version is read as a string and anything else is refused", () => {
  assert.equal(parsePackageVersion('{"version":"0.14.0"}'), "0.14.0");
  for (const text of ["null", "[]", "{}", '{"version":1}'])
    assert.throws(() => parsePackageVersion(text), {
      name: "AssertionError",
      message: /package version required/,
    });
});

test("content that is not a part object is no witness and does not crash the check", () => {
  const turn = {
    inducedMissingResult: true,
    nativeReturned: { stdout: "native" },
    returned: { stdout: "" },
    resultRead: { kind: "missing" },
    modelSelection: { provider: "claude", model: "sonnet" },
    promptEvidence: { form: "native-session", sessionId: "one" },
  };
  assert.throws(
    () =>
      verifyExploreSmoke({
        result: { result: "complete" },
        selection: turn.modelSelection,
        evidence: [turn, turn],
        session: [
          { type: "assistant", message: { content: [null, "text"] } },
          { type: "user", message: { content: [null] } },
        ],
      }),
    { name: "AssertionError", message: /Bash witness result required/ },
  );
});

test("a later turn without prompt evidence fails the check as an assertion", () => {
  const selection = { provider: "claude", model: "sonnet" };
  const turn = {
    inducedMissingResult: true,
    nativeReturned: { stdout: "native" },
    returned: { stdout: "" },
    resultRead: { kind: "missing" },
    modelSelection: selection,
    promptEvidence: { form: "native-session", sessionId: "one" },
  };
  assert.throws(
    () =>
      verifyExploreSmoke({
        result: { result: "complete" },
        selection,
        evidence: [turn, { modelSelection: selection }],
        session: [],
      }),
    { name: "AssertionError" },
  );
});
