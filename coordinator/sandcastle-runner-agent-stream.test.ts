// The agent's stream-json output reaches `<task>-<phase>-<n>.stream.jsonl` in the diagnostics folder as it arrives,
// driven through the runner's `logging.onAgentStreamEvent` callback and a fake sandbox.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  claudeResult,
  claudeToolResult,
  claudeToolUse,
} from "./provider-stream-fixtures.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  fakeSandbox,
  fakeWorktrees,
  phaseContext,
  resultBlock,
  runnerOptions,
  runnerRoot,
  type ModelTurn,
} from "./sandcastle-runner-fakes.ts";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";

const QUESTION = resultBlock({ result: "question", questions: ["Which?"] });

// Runs one implementation phase whose model turn feeds `lines` to the stream callback; returns the diagnostics folder.
async function phaseStreaming(
  t: test.TestContext,
  lines: string[],
  prepare?: (streamPath: string) => Promise<void>,
) {
  withoutClaudeCodeTmpdir(t);
  const root = await runnerRoot();
  t.after(() => rm(root.root, { recursive: true, force: true }));
  const run: ModelTurn = async (options) => {
    await prepare?.(
      options.logging.path.replace(/\.raw\.log$/, ".stream.jsonl"),
    );
    for (const line of lines)
      options.logging.onAgentStreamEvent?.({ type: "raw", line });
    return { stdout: QUESTION, commits: [], iterations: [] };
  };
  const runner = new SandcastlePhaseRunner(
    runnerOptions(
      root,
      fakeWorktrees(() => fakeSandbox({ head: root.head, run }))
        .createWorktreeImpl,
      { runId: "run-1" },
    ),
  );
  const result = await runner.run(
    "implementation",
    phaseContext(root.head, {}),
  );
  const names = await readdir(root.diagnostics);
  const stream = names.find((name) => name.endsWith(".stream.jsonl"));
  return { result, root, stream };
}

test("a phase's stream lines, tool results included, are appended to its .stream.jsonl in arrival order", async (t) => {
  const lines = [
    `${claudeToolUse("t1", "Bash")}\n`,
    claudeToolResult("t1", "ls output"),
    `${claudeResult("done")}\n`,
  ];
  const { result, root, stream } = await phaseStreaming(t, lines);
  assert.partialDeepStrictEqual(result, { result: "question" });
  assert.match(stream ?? "", /-implementation-1\.stream\.jsonl$/u);
  const path = join(root.diagnostics, stream ?? "");
  assert.equal(
    await readFile(path, "utf8"),
    `${lines.map((line) => line.replace(/\n$/u, "")).join("\n")}\n`,
  );
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("past the size cap the file ends with the cut marker and grows no further", async (t) => {
  const big = JSON.stringify({ text: "x".repeat(10 * 1024 * 1024) });
  const { root, stream } = await phaseStreaming(t, [
    '{"first":1}',
    big,
    big,
    '{"late":1}',
  ]);
  const text = await readFile(join(root.diagnostics, stream ?? ""), "utf8");
  const lines = text.trimEnd().split("\n");
  assert.equal(lines[0], '{"first":1}');
  assert.equal(lines.length, 3);
  assert.deepEqual(JSON.parse(lines[2] ?? ""), {
    type: "stream-cut",
    reason: "size-cap",
  });
  assert.ok(!text.includes("late"));
});

// factory_ops reads this file (coordinator/README.md); `UPDATE_GOLDEN=1` rewrites it on purpose.
test("a stream cut at the size cap is byte-identical to its fixture", async (t) => {
  const fixture = new URL(
    "./fixtures/written-format/stream-cut.jsonl",
    import.meta.url,
  );
  const big = JSON.stringify({ text: "x".repeat(17 * 1024 * 1024) });
  const { root, stream } = await phaseStreaming(t, [
    '{"type":"system","subtype":"init"}',
    big,
  ]);
  const actual = await readFile(join(root.diagnostics, stream ?? ""), "utf8");
  if (process.env.UPDATE_GOLDEN) await writeFile(fixture, actual);
  assert.equal(actual, await readFile(fixture, "utf8"));
});

test("a failing stream write is recorded once and the phase still completes", async (t) => {
  const errors: string[] = [];
  // A host without GNU sed logs its own line, so only the stream's lines count.
  t.mock.method(console, "error", (message: string) => {
    if (message.startsWith("Could not write the agent stream diagnostics"))
      errors.push(message);
  });
  const { result } = await phaseStreaming(t, ['{"a":1}', '{"b":2}'], (path) =>
    mkdir(path),
  );
  assert.partialDeepStrictEqual(result, { result: "question" });
  assert.equal(errors.length, 1);
});
