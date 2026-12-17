// The correction turn: one more resumed turn, after the shape Continuation, for a failure the coordinator cannot
// normalize away: pull request text that breaks a rule, or an `invalid` result the Continuation did not fix. It runs
// in the guarded region, so the same session fixes it before any GitHub write. Fake model turns; no real model.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { InvalidResultError } from "./invalid-result-error.ts";
import {
  block,
  committingTurn,
  continuationHarness,
  CONTINUATION_PROMPT,
  resumePrompts,
} from "./sandcastle-runner-turn-fixtures.ts";

const text = {
  prTitle: "feat: add the loader",
  prSummary: "Adds the loader.\n\n```text\nsave\n```",
  prEvidence: "Before: red. After: green.",
  prMergeDanger: "**Door:** two-way",
};
const implemented = (extra = {}) =>
  block(
    JSON.stringify({
      result: "implemented",
      summary: "Added the loader.",
      ...extra,
    }),
  );
const withoutSummary = () => {
  const { prSummary: _omitted, ...rest } = text;
  return implemented(rest);
};

type Harness = Awaited<ReturnType<typeof continuationHarness>>;
interface Recorded {
  kind: string;
  reason: string;
  evidence: string[];
}

async function run(
  phase: string,
  harness: Harness,
  requirePullRequestText = true,
) {
  harness.context.requirePullRequestText = requirePullRequestText;
  return (await harness.runner.run(phase, harness.context as never)) as Record<
    string,
    unknown
  >;
}

const prompts = (harness: Harness) =>
  resumePrompts(harness).map((call) => call.prompt ?? "");
const logPath = (harness: Harness, index: number) => {
  const call = resumePrompts(harness)[index];
  assert.ok(call, `resume ${index}`);
  return (call.resumeOptions as { logging: { path: string } }).logging.path;
};
const lastCorrection = (harness: Harness) =>
  harness.corrections.at(-1) as Recorded;
const lastContinuation = (harness: Harness) =>
  harness.continuations.at(-1) as Recorded;

test("pull request text that breaks a rule is sent back once in the same session, and the fixed text is used", async () => {
  const harness = await continuationHarness({
    first: ({ moveHead, committed }) => {
      moveHead();
      return { stdout: withoutSummary(), commits: [{ sha: committed }] };
    },
    // The first turn's own resume is the correction turn: there was no Continuation to spend.
    resumed: () => ({ stdout: implemented(text) }),
  });
  try {
    const result = await run("implementation", harness);
    assert.equal(result.prSummary, text.prSummary);
    assert.equal(prompts(harness).length, 1);
    assert.match(
      prompts(harness)[0] ?? "",
      /Result requires a non-empty prSummary/u,
    );
    assert.doesNotMatch(prompts(harness)[0] ?? "", /ended without/u);
    assert.deepEqual(harness.continuations, []);
    assert.equal(harness.corrections.length > 0, true);
    assert.deepEqual(lastCorrection(harness), {
      kind: "pr-text",
      reason: "Result requires a non-empty prSummary",
      evidence: [
        "evidence/check-retention-test/implementation-attempt-001-1.json",
        "evidence/check-retention-test/implementation-attempt-001-2.json",
      ],
    });
  } finally {
    await harness.cleanup();
  }
});

test("a failure the Continuation fixed spends no correction turn", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "interim message" }),
    resumed: committingTurn(implemented(text)),
  });
  try {
    const result = await run("implementation", harness);
    assert.equal(result.prSummary, text.prSummary);
    assert.equal(resumePrompts(harness).length, 1);
    assert.equal(prompts(harness)[0], CONTINUATION_PROMPT);
    assert.deepEqual(harness.corrections, []);
  } finally {
    await harness.cleanup();
  }
});

test("pull request text that still breaks a rule after the Continuation gets the correction turn", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "interim message" }),
    resumed: committingTurn(withoutSummary()),
    corrected: () => ({ stdout: implemented(text) }),
  });
  try {
    const result = await run("implementation", harness);
    assert.equal(result.prSummary, text.prSummary);
    assert.equal(prompts(harness).length, 2);
    assert.equal(prompts(harness)[0], CONTINUATION_PROMPT);
    assert.match(
      prompts(harness)[1] ?? "",
      /Result requires a non-empty prSummary/u,
    );
    assert.equal(lastContinuation(harness).kind, "missing");
    assert.equal(lastCorrection(harness).kind, "pr-text");
    assert.match(
      logPath(harness, 1),
      /check-retention-test-implementation-1-correction\.raw\.log$/u,
    );
  } finally {
    await harness.cleanup();
  }
});

test("pull request text that is still broken after the correction turn is returned as written, for the engine to end the run", async () => {
  const harness = await continuationHarness({
    first: ({ moveHead, committed }) => {
      moveHead();
      return { stdout: withoutSummary(), commits: [{ sha: committed }] };
    },
    resumed: () => ({ stdout: withoutSummary() }),
  });
  try {
    const result = await run("implementation", harness);
    assert.equal(result.prSummary, undefined);
    assert.equal(result.prEvidence, text.prEvidence);
    assert.equal(resumePrompts(harness).length, 1);
    assert.equal(lastCorrection(harness).kind, "pr-text");
  } finally {
    await harness.cleanup();
  }
});

test("a run that publishes nothing needs no pull request text and spends no correction turn", async () => {
  const harness = await continuationHarness({
    first: ({ moveHead, committed }) => {
      moveHead();
      return {
        stdout: implemented(),
        commits: [{ sha: committed }],
      };
    },
    resumed: () => ({ stdout: "unused" }),
  });
  try {
    await run("implementation", harness, false);
    assert.deepEqual(resumePrompts(harness), []);
    assert.deepEqual(harness.corrections, []);
  } finally {
    await harness.cleanup();
  }
});

test("a question needs no pull request text", async () => {
  const harness = await continuationHarness({
    first: () => ({
      stdout: block('{"result":"question","questions":["Which one?"]}'),
    }),
    resumed: () => ({ stdout: "unused" }),
  });
  try {
    const result = await run("implementation", harness);
    assert.equal(result.result, "question");
    assert.deepEqual(resumePrompts(harness), []);
  } finally {
    await harness.cleanup();
  }
});

const INVALID = block('{"result":"implemented","summary":"x"');

test("an invalid result the Continuation fixed spends no correction turn", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: INVALID }),
    resumed: committingTurn(implemented(text)),
    corrected: () => ({ stdout: "unused" }),
  });
  try {
    await run("implementation", harness);
    assert.equal(resumePrompts(harness).length, 1);
    assert.deepEqual(harness.corrections, []);
    assert.equal(lastContinuation(harness).kind, "invalid");
  } finally {
    await harness.cleanup();
  }
});

test("an invalid result that survives the Continuation is fixed by the correction turn and the phase continues", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: INVALID }),
    resumed: () => ({ stdout: INVALID }),
    corrected: ({ moveHead, committed }) => {
      moveHead();
      return {
        stdout: implemented(text),
        commits: [{ sha: committed }],
      };
    },
  });
  try {
    const result = await run("implementation", harness);
    assert.equal(result.head, harness.committed);
    assert.equal(result.prTitle, text.prTitle);
    assert.equal(resumePrompts(harness).length, 2);
    assert.match(prompts(harness)[1] ?? "", /Your result could not be used/u);
    assert.equal(lastContinuation(harness).kind, "invalid");
    assert.equal(harness.corrections.length > 0, true);
    assert.equal(lastCorrection(harness).kind, "invalid-result");
    assert.equal(lastCorrection(harness).evidence.length, 2);
  } finally {
    await harness.cleanup();
  }
});

test("an invalid result that also survives the correction turn ends the phase invalid-result, with all three turns", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: INVALID }),
    resumed: () => ({ stdout: INVALID }),
    corrected: () => ({ stdout: INVALID }),
  });
  try {
    await assert.rejects(run("implementation", harness), (error) => {
      assert.ok(error instanceof InvalidResultError);
      assert.equal(error.turns.length, 3);
      return true;
    });
    assert.equal(lastCorrection(harness).kind, "invalid-result");
  } finally {
    await harness.cleanup();
  }
});

test("a reviewer that committed without PR text, or with a broken field, gets the correction turn", async () => {
  for (const [name, first] of [
    ["no text", block('{"result":"reviewed","summary":"s"}')],
    [
      "a closing-directive-only field",
      block(
        JSON.stringify({
          result: "reviewed",
          summary: "s",
          prSummary: "Closes #5",
          prEvidence: "e",
          prMergeDanger: "m",
        }),
      ),
    ],
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
    const harness = await continuationHarness({
      first: ({ moveHead, committed }) => {
        moveHead();
        return { stdout: first, commits: [{ sha: committed }] };
      },
      resumed: () => ({
        stdout: block(
          JSON.stringify({
            result: "reviewed",
            summary: "s",
            prSummary: "Updated.\n\n```text\nsave\n```",
            prEvidence: "e",
            prMergeDanger: "m",
          }),
        ),
      }),
    });
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
      const result = await run("review", harness);
      assert.equal(result.prSummary, "Updated.\n\n```text\nsave\n```", name);
      assert.equal(resumePrompts(harness).length, 1, name);
      assert.equal(lastCorrection(harness).kind, "pr-text", name);
    } finally {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
      await harness.cleanup();
    }
  }
});

test("a reviewer that changed nothing needs no PR text", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: block('{"result":"reviewed","summary":"s"}') }),
    resumed: () => ({ stdout: "unused" }),
  });
  try {
    await run("review", harness);
    assert.deepEqual(resumePrompts(harness), []);
  } finally {
    await harness.cleanup();
  }
});
