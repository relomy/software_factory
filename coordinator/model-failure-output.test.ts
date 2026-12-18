// What a failed model invocation keeps of its output: the JSON event stream (which Sandcastle's thrown error
// omits whenever stderr is non-blank), per turn, bounded, and only for a failed invocation.
import assert from "node:assert/strict";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import {
  claudeAssistantText,
  claudeResult,
  codexAgentMessage,
  codexErrorEventWithBareError,
  codexErrorEventWithErrorData,
  codexStreamError,
} from "./provider-stream-fixtures.ts";
import { ERROR_EXCERPT_LIMIT } from "./error-output.ts";
import type { PhaseContext } from "./run-task-types.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";
import { InvalidResultError } from "./invalid-result-error.ts";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";

const USAGE = "You have reached your usage limit";
const BANNER = "codex exited with code 1:\nReading prompt from stdin...";
const usageEvent = (message = USAGE) => codexStreamError(message);
// These tests are about how a Codex failure is reported: its stderr and its JSON event stream.
const codexHarness = (
  turn: ModelTurn,
  extra: Parameters<typeof agentPhaseHarness>[1] = {},
) => agentPhaseHarness(turn, { provider: "codex", ...extra });
const raw = (options: Parameters<ModelTurn>[0], line: string) =>
  options.logging.onAgentStreamEvent!({ type: "raw", line });
const BAD_BLOCK =
  '<factory-result>{"result":"question","questions":["Which?"]}}</factory-result>';

async function failure(
  harness: Awaited<ReturnType<typeof agentPhaseHarness>>,
  phase = "implementation",
): Promise<Error> {
  try {
    await harness.runner.run(phase, harness.context as PhaseContext);
  } catch (error) {
    return error as Error;
  }
  assert.fail("the phase should have failed");
}

test("Codex: a failed invocation's message gains the error event text beside stderr, on the same error object", async () => {
  const harness = await codexHarness(async (options) => {
    raw(options, usageEvent());
    throw new Error(BANNER);
  });
  try {
    const error = await failure(harness);
    assert.match(error.message, /^codex exited with code 1:/u);
    assert.match(error.message, /Reading prompt from stdin/u);
    assert.match(error.message, new RegExp(USAGE, "u"));
  } finally {
    await harness.cleanup();
  }
});

// The reader takes the message the way Sandcastle's own parser does, which accepts shapes `codex exec --json` does not
// document: `error` as a string, and `error.data.message`.
for (const [shape, event] of [
  ["a bare string", codexErrorEventWithBareError],
  ["error.data.message", codexErrorEventWithErrorData],
] as const)
  test(`Codex: an error event whose error is ${shape} gains its text beside stderr`, async () => {
    const harness = await codexHarness(async (options) => {
      raw(options, event(USAGE));
      throw new Error(BANNER);
    });
    try {
      const error = await failure(harness);
      assert.match(error.message, /^codex exited with code 1:/u);
      assert.match(error.message, new RegExp(USAGE, "u"));
      assert.doesNotMatch(error.message, /"type":"error"/u);
    } finally {
      await harness.cleanup();
    }
  });

test("Codex: an unusable result keeps its typed error, head and commits when stream output was captured", async () => {
  const harness = await codexHarness(async (options) => {
    raw(options, codexAgentMessage("stdout"));
    return { stdout: BAD_BLOCK, commits: [{ sha: "9".repeat(40) }] };
  });
  try {
    const error = await failure(harness);
    assert.ok(error instanceof InvalidResultError);
    assert.deepEqual(error.commits, [{ sha: "9".repeat(40) }]);
    assert.equal(error.kind, "invalid");
    assert.equal(error.blocks.length, 1);
    assert.doesNotMatch(error.message, /item\.completed/u);
  } finally {
    await harness.cleanup();
  }
});

test("Codex: a post-invocation failure never gets stream text appended", async () => {
  const harness = await codexHarness(async (options) => {
    raw(options, usageEvent("prompt echo and file contents"));
    return { stdout: "no result block here", commits: [] };
  });
  try {
    const error = await failure(harness);
    assert.match(error.message, /contained no <factory-result> block/u);
    assert.doesNotMatch(error.message, /prompt echo/u);
  } finally {
    await harness.cleanup();
  }
});

test("Codex: a failed resume names only the resumed turn's output, not the first turn's", async () => {
  const harness = await codexHarness(async (options) => {
    raw(options, usageEvent("first turn noise"));
    return {
      stdout: BAD_BLOCK,
      commits: [],
      resume: async (
        _prompt: string,
        resumeOptions: Parameters<ModelTurn>[0],
      ) => {
        raw(resumeOptions, usageEvent(USAGE));
        throw new Error(BANNER);
      },
    };
  });
  try {
    const error = await failure(harness);
    assert.match(error.message, new RegExp(USAGE, "u"));
    assert.doesNotMatch(error.message, /first turn noise/u);
  } finally {
    await harness.cleanup();
  }
});

test("Claude's fixed failure message gets no stream text, even when stream events were captured", async (t) => {
  withoutClaudeCodeTmpdir(t);
  const harness = await agentPhaseHarness(async (options) => {
    // Claude's own stream lines, which carry the text the message must not.
    raw(options, claudeAssistantText("claude stream canary"));
    raw(options, claudeResult("claude stream canary"));
    throw new Error("invalid auth reset at invented time");
  });
  try {
    const error = await failure(harness);
    assert.match(error.message, /^Claude invocation failed; /u);
    assert.doesNotMatch(error.message, /canary|reset at|usage limit/u);
  } finally {
    await harness.cleanup();
  }
});

test("Codex: a banner line does not hide the tail of the stream when no event carries an error", async () => {
  const harness = await codexHarness(async (options) => {
    raw(options, "Reading prompt from stdin...");
    raw(options, codexAgentMessage("last words"));
    throw new Error("codex exited with code 1:\n");
  });
  try {
    const error = await failure(harness);
    assert.match(error.message, /last words/u);
  } finally {
    await harness.cleanup();
  }
});

test("Codex: a stream already contained in stderr is not repeated, even with other text between its lines", async () => {
  const stderr = "codex exited with code 1:\nline one\nnoise\nline two\n";
  const harness = await codexHarness(async (options) => {
    raw(options, "line one");
    raw(options, "line two");
    throw new Error(stderr);
  });
  try {
    const error = await failure(harness);
    assert.equal(error.message, stderr);
  } finally {
    await harness.cleanup();
  }
});

test("Codex: a stderr-only failure keeps its message and is not made an unusable-result outcome", async () => {
  const harness = await codexHarness(async () => {
    throw new Error(BANNER);
  });
  try {
    const error = await failure(harness);
    assert.equal(error.message, BANNER);
    assert.equal(error instanceof InvalidResultError, false);
  } finally {
    await harness.cleanup();
  }
});

test("Codex: a long stream keeps only the bounded end, in the message and the diagnostic", async () => {
  const ending = "usage limit reached at the end";
  const harness = await codexHarness(async (options) => {
    raw(options, usageEvent(`${"x".repeat(6000)}${ending}`));
    throw new Error(BANNER);
  });
  try {
    const error = await failure(harness);
    assert.ok(error.message.length <= ERROR_EXCERPT_LIMIT);
    assert.ok(error.message.trimEnd().endsWith(ending));
    const text = await readFile(
      join(
        harness.runner.diagnosticsDirectory,
        "check-retention-test-implementation-1-model-error.txt",
      ),
      "utf8",
    );
    const stream = text.split("stdout stream:\n")[1] as string;
    assert.ok(stream.length <= ERROR_EXCERPT_LIMIT);
    assert.ok(stream.trimEnd().endsWith(ending));
  } finally {
    await harness.cleanup();
  }
});

test("Codex: the diagnostic file is written for real, owner-only, with both channels", async () => {
  const harness = await codexHarness(async (options) => {
    raw(options, usageEvent());
    throw new Error(BANNER);
  });
  try {
    await failure(harness);
    const path = join(
      harness.runner.diagnosticsDirectory,
      "check-retention-test-implementation-1-model-error.txt",
    );
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const text = await readFile(path, "utf8");
    assert.match(text, /^stderr:\n/u);
    assert.match(text, /Reading prompt from stdin/u);
    assert.match(text, new RegExp(USAGE, "u"));
  } finally {
    await harness.cleanup();
  }
});

test("Codex: a failing diagnostic write cannot mask the original failure", async () => {
  const harness = await codexHarness(async (options) => {
    raw(options, usageEvent());
    throw new Error(BANNER);
  });
  // A directory where the model error file goes, so writing that file fails.
  await mkdir(
    join(
      harness.runner.diagnosticsDirectory,
      "check-retention-test-implementation-1-model-error.txt",
    ),
    { recursive: true },
  );
  try {
    const error = await failure(harness);
    assert.match(error.message, /Reading prompt from stdin/u);
    assert.doesNotMatch(error.message, /EISDIR|model-error/u);
  } finally {
    await harness.cleanup();
  }
});
