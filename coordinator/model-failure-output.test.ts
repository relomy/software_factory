// What a failed model invocation keeps of its output: the JSON event stream (which Sandcastle's thrown error
// omits whenever stderr is non-blank), per turn, bounded, and only for a failed invocation.
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { ERROR_EXCERPT_LIMIT } from "./error-output.ts";
import type { PhaseContext } from "./run-task-types.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";
import { InvalidResultError } from "./invalid-result-error.ts";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";

const USAGE = "You have reached your usage limit";
const BANNER = "codex exited with code 1:\nReading prompt from stdin...";
const usageEvent = (message = USAGE) =>
  JSON.stringify({ type: "error", error: { data: { message } } });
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

test("a failed invocation's message gains the error event text beside stderr, on the same error object", async () => {
  const harness = await agentPhaseHarness(async (options) => {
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

test("an unusable result keeps its typed error, head and commits when stream output was captured", async () => {
  const harness = await agentPhaseHarness(async (options) => {
    raw(options, JSON.stringify({ type: "item.completed", item: "stdout" }));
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

test("a post-invocation failure never gets stream text appended", async () => {
  const harness = await agentPhaseHarness(async (options) => {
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

test("a failed resume names only the resumed turn's output, not the first turn's", async () => {
  const harness = await agentPhaseHarness(async (options) => {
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
  // A privately provisioned token: an owner-only file in an owner-only directory outside the run's storage.
  const tokenDirectory = await mkdtemp(join(tmpdir(), "factory-token-"));
  const claudeTokenFile = join(tokenDirectory, "token");
  await writeFile(claudeTokenFile, "token", { mode: 0o600 });
  const harness = await agentPhaseHarness(
    async (options) => {
      raw(options, usageEvent("claude stream canary"));
      throw new Error("invalid auth reset at invented time");
    },
    {
      modelSelection: { provider: "claude", model: "sonnet" },
      codexHome: undefined,
      claudeTokenFile,
    },
  );
  try {
    const error = await failure(harness);
    assert.match(error.message, /^Claude invocation failed; /u);
    assert.doesNotMatch(error.message, /canary|reset at|usage limit/u);
  } finally {
    await harness.cleanup();
    await rm(tokenDirectory, { recursive: true, force: true });
  }
});

test("a banner line does not hide the tail of the stream when no event carries an error", async () => {
  const harness = await agentPhaseHarness(async (options) => {
    raw(options, "Reading prompt from stdin...");
    raw(
      options,
      JSON.stringify({ type: "item.completed", text: "last words" }),
    );
    throw new Error("codex exited with code 1:\n");
  });
  try {
    const error = await failure(harness);
    assert.match(error.message, /last words/u);
  } finally {
    await harness.cleanup();
  }
});

test("a stream already contained in stderr is not repeated, even with other text between its lines", async () => {
  const stderr = "codex exited with code 1:\nline one\nnoise\nline two\n";
  const harness = await agentPhaseHarness(async (options) => {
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

test("a stderr-only failure keeps its message and is not made an unusable-result outcome", async () => {
  const harness = await agentPhaseHarness(async () => {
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

test("a long stream keeps only the bounded end, in the message and the diagnostic", async () => {
  const ending = "usage limit reached at the end";
  const harness = await agentPhaseHarness(async (options) => {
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

test("the diagnostic file is written for real, owner-only, with both channels", async () => {
  const harness = await agentPhaseHarness(async (options) => {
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

test("a failing diagnostic write cannot mask the original failure", async () => {
  const harness = await agentPhaseHarness(async (options) => {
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
