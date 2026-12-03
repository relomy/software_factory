// C2 (#637): the runner's constructor validates its options in a fixed order. Each option set maps to the first error
// the constructor throws, or to none. Built with `Reflect.construct`, so an option set may break the declared types.
import assert from "node:assert/strict";
import test from "node:test";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";

const REQUEST = "Sandcastle execution requires a non-empty task.request";
const ARGUMENTS =
  "Sandcastle execution requires --repo, --branch, --model, and task cache directory; Codex requires --codex-home; Claude requires --claude-token-file before execution";
const RUNTIME = "Sandcastle execution requires a task-owned runtime directory";
const CHECKS =
  "Sandcastle execution requires check commands (from .factory.json) unless running Explore";
const SETUP = "Sandcastle setup commands must be non-blank strings";
const BRANCH = "Branch must be a safe, explicit Git branch name";
const SELECTION =
  "Model work requires reliable provider identity and an explicit --model; start a new run when historical identity is unknown";

const valid = {
  task: {
    id: "construction",
    request: "Do it.",
    input: { head: "1".repeat(40) },
  },
  repositoryPath: "/repo",
  branch: "factory/construction",
  model: "gpt-6-luna",
  codexHome: "/task/codex-home",
  checks: ["npm test"],
  diagnosticsDirectory: "/task/diagnostics",
  cacheDirectory: "/task/cache",
  runtimeDirectory: "/task/runtime",
};
const claude = { provider: "claude", model: "sonnet" };

// [what the option set is, the options over `valid` (an `undefined` value leaves the option out), the first error].
const table: Array<[string, Record<string, unknown>, string | null]> = [
  ["a valid Codex runner", {}, null],
  ["a missing request", { task: { id: "t", input: {} } }, REQUEST],
  ["a blank request", { task: { id: "t", request: " \n" } }, REQUEST],
  [
    "a request that is not a string",
    { task: { id: "t", request: 7 } },
    REQUEST,
  ],
  ["a missing repository", { repositoryPath: undefined }, ARGUMENTS],
  ["a missing branch", { branch: undefined }, ARGUMENTS],
  ["a missing model", { model: undefined }, ARGUMENTS],
  ["a Codex runner without a Codex home", { codexHome: undefined }, ARGUMENTS],
  ["a missing cache directory", { cacheDirectory: undefined }, ARGUMENTS],
  [
    "a Claude runner without a Codex home",
    { modelSelection: claude, codexHome: undefined },
    null,
  ],
  [
    "a null selection without a model",
    { modelSelection: null, model: undefined },
    null,
  ],
  [
    "a checks-only runner without a model or Codex home",
    { checksOnly: true, model: undefined, codexHome: undefined },
    null,
  ],
  ["a missing runtime directory", { runtimeDirectory: undefined }, RUNTIME],
  ["checks that are not a list", { checks: "npm test" }, CHECKS],
  ["a blank check", { checks: ["npm test", " "] }, CHECKS],
  ["no checks outside Explore", { checks: [] }, CHECKS],
  ["no checks in Explore", { checks: [], exploration: true }, null],
  ["setup that is not a list", { setup: "npm ci" }, SETUP],
  ["a blank setup command", { setup: ["npm ci", ""] }, SETUP],
  ["a setup command that is not a string", { setup: [42] }, SETUP],
  ["a branch starting with a dash", { branch: "-x" }, BRANCH],
  ["a branch with '..'", { branch: "factory/a..b" }, BRANCH],
  ["a branch ending in '/'", { branch: "factory/" }, BRANCH],
  ["a branch of 121 characters", { branch: `f${"x".repeat(120)}` }, BRANCH],
  [
    "an unknown provider",
    { modelSelection: { provider: "other", model: "m" } },
    SELECTION,
  ],
  [
    "a model with a line break",
    { modelSelection: { provider: "codex", model: "a\nb" } },
    SELECTION,
  ],
  // When several options are wrong, the first check in the order wins.
  [
    "a blank request and no repository",
    { task: { id: "t", request: "" }, repositoryPath: undefined },
    REQUEST,
  ],
  [
    "no repository and no runtime directory",
    { repositoryPath: undefined, runtimeDirectory: undefined },
    ARGUMENTS,
  ],
  [
    "no runtime directory and no checks",
    { runtimeDirectory: undefined, checks: [] },
    RUNTIME,
  ],
  ["a blank check and blank setup", { checks: [""], setup: [""] }, CHECKS],
  ["blank setup and an unsafe branch", { setup: [""], branch: "a/" }, SETUP],
  [
    "an unsafe branch and an unknown provider",
    { branch: "a/", modelSelection: { provider: "other", model: "m" } },
    BRANCH,
  ],
];

function construct(overrides: Record<string, unknown>) {
  const options: Record<string, unknown> = { ...valid, ...overrides };
  for (const [key, value] of Object.entries(overrides))
    if (value === undefined) delete options[key];
  Reflect.construct(SandcastlePhaseRunner, [options]);
}

test("the constructor throws a TypeError when it gets no options", () => {
  assert.throws(() => Reflect.construct(SandcastlePhaseRunner, []), TypeError);
});

for (const [name, overrides, expected] of table)
  test(`constructor validation: ${name}`, () => {
    if (expected === null) assert.doesNotThrow(() => construct(overrides));
    else assert.throws(() => construct(overrides), { message: expected });
  });
