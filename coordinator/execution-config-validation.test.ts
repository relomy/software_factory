// The execution configuration of a saved run is checked where it is read back: a record the coordinator wrote loads as
// it was written (every field optional, other fields kept), and a field of the wrong type is refused by name.
import assert from "node:assert/strict";
import test from "node:test";
import { parseExecutionConfig } from "./execution-config-validation.ts";

const RULES = {
  lineLimit: 7,
  lintConfigPaths: ["lint/**"],
  sensitivePaths: [],
};

test("parseExecutionConfig returns an absent configuration as absent", () => {
  assert.equal(parseExecutionConfig(undefined), undefined);
  assert.equal(parseExecutionConfig(null), undefined);
});

test("parseExecutionConfig types the fields the engine reads and keeps the others", () => {
  const parsed = parseExecutionConfig({
    runner: "sandcastle",
    provider: "codex",
    model: "m",
    modelSelection: { provider: "codex", model: "m", effort: "high" },
    readinessOnly: false,
    checkCommands: ["a"],
    setupCommands: [],
    factoryConfigCommit: "a".repeat(40),
    authDirectory: null,
    repositoryPath: "/repo",
    branch: null,
    deadlineMinutes: 30,
    future: { kept: true },
  });
  assert.equal(parsed?.runner, "sandcastle");
  assert.equal(parsed?.model, "m");
  assert.deepEqual(parsed?.modelSelection, {
    provider: "codex",
    model: "m",
    effort: "high",
  });
  assert.equal(parsed?.authDirectory, null);
  assert.equal(parsed?.deadlineMinutes, 30);
  assert.deepEqual(parsed?.checkCommands, ["a"]);
  assert.deepEqual(
    Object.entries(parsed ?? {}).find(([key]) => key === "future")?.[1],
    { kept: true },
  );
});

test("parseExecutionConfig accepts a legacy record that lacks every optional field", () => {
  assert.deepEqual(parseExecutionConfig({}), {});
  assert.deepEqual(parseExecutionConfig({ runner: "fixture" }), {
    runner: "fixture",
  });
  assert.equal(
    parseExecutionConfig({ modelSelection: null })?.modelSelection,
    null,
  );
});

test("parseExecutionConfig refuses a field of the wrong type, naming it", () => {
  assert.throws(
    () => parseExecutionConfig("sandcastle"),
    /executionConfig must be an object/,
  );
  assert.throws(
    () => parseExecutionConfig({ runner: 3 }),
    /executionConfig\.runner must be a string/,
  );
  assert.throws(
    () => parseExecutionConfig({ model: 3 }),
    /executionConfig\.model must be a string or null/,
  );
  assert.throws(
    () => parseExecutionConfig({ modelSelection: { model: 3 } }),
    /executionConfig\.modelSelection\.model must be a string/,
  );
  assert.throws(
    () => parseExecutionConfig({ deadlineMinutes: "30" }),
    /executionConfig\.deadlineMinutes must be a number/,
  );
  assert.throws(
    () => parseExecutionConfig({ readinessOnly: "no" }),
    /executionConfig\.readinessOnly must be a boolean/,
  );
});

test("parseExecutionConfig reads the saved handoff rules", () => {
  assert.deepEqual(parseExecutionConfig({ handoff: RULES })?.handoff, RULES);
});

const withRule = (key: keyof typeof RULES, value: unknown) => ({
  ...RULES,
  [key]: value,
});

// A saved run cannot carry rules that .factory.json would have been refused for.
test("parseExecutionConfig refuses a wrong saved handoff rule, naming it", () => {
  const refused: [unknown, RegExp][] = [
    [[], /"executionConfig\.handoff" must be a JSON object/u],
    [{ ...RULES, sensitivePath: [] }, /unknown field "[^"]*\.sensitivePath"/u],
    ...[0, -1, 1.5, "7", null, undefined].map(
      (lineLimit): [unknown, RegExp] => [
        withRule("lineLimit", lineLimit),
        /\.lineLimit" must be a positive whole number/u,
      ],
    ),
  ];
  for (const key of ["lintConfigPaths", "sensitivePaths"] as const) {
    const list = new RegExp(
      `\\.${key}" must be an array of non-blank strings`,
      "u",
    );
    const item = new RegExp(
      `\\.${key}\\[1\\]" must be a non-blank string`,
      "u",
    );
    for (const value of ["a", null, undefined])
      refused.push([withRule(key, value), list]);
    for (const entry of [1, " "])
      refused.push([withRule(key, ["a", entry]), item]);
  }
  for (const [handoff, problem] of refused)
    assert.throws(
      () => parseExecutionConfig({ handoff }),
      { message: problem },
      JSON.stringify(handoff),
    );
});
