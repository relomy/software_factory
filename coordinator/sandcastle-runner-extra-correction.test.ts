// The extra correction hook: a caller's own reason to spend the phase's one correction turn, consulted only when
// neither pull request text nor an invalid result asks for it. Fake model turns; no real model.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { prTextFields } from "./pull-request-text-fixtures.ts";
import {
  block,
  continuationHarness,
  resumePrompts,
} from "./sandcastle-runner-turn-fixtures.ts";

const implemented = (summary: string) =>
  block(JSON.stringify({ result: "implemented", summary }));
// An implementation must commit, so the first turn does.
const committing =
  (summary: string) =>
  ({ moveHead, committed }: { moveHead: () => void; committed: string }) => {
    moveHead();
    return { stdout: implemented(summary), commits: [{ sha: committed }] };
  };
const PROMPT = "One more thing before you finish.";

type Harness = Awaited<ReturnType<typeof continuationHarness>>;

const run = async (harness: Harness) =>
  (await harness.runner.run(
    "implementation",
    harness.context as never,
  )) as Record<string, unknown>;

const prompts = (harness: Harness) =>
  resumePrompts(harness).map((call) => call.prompt);

test("a prompt from the extra correction hook is sent back in the same session, and the corrected result is used", async () => {
  const harness = await continuationHarness({
    first: committing("first"),
    resumed: () => ({ stdout: implemented("second") }),
  });
  const consulted: unknown[] = [];
  harness.context.extraCorrection = (output) => {
    consulted.push((output as { summary: string }).summary);
    return { prompt: PROMPT };
  };
  try {
    const result = await run(harness);
    assert.equal(result.summary, "second");
    assert.deepEqual(prompts(harness), [PROMPT]);
    assert.deepEqual(consulted, ["first"]);
    assert.deepEqual(harness.corrections.at(-1), {
      kind: "extra",
      reason: "the phase asked for a follow-up",
      evidence: [
        "evidence/check-retention-test/implementation-attempt-001-1.json",
        "evidence/check-retention-test/implementation-attempt-001-2.json",
      ],
    });
  } finally {
    await harness.cleanup();
  }
});

test("a hook that returns nothing spends no correction turn", async () => {
  const harness = await continuationHarness({
    first: committing("first"),
    resumed: () => ({ stdout: implemented("second") }),
  });
  harness.context.extraCorrection = () => undefined;
  try {
    const result = await run(harness);
    assert.equal(result.summary, "first");
    assert.deepEqual(prompts(harness), []);
    assert.deepEqual(harness.corrections, []);
  } finally {
    await harness.cleanup();
  }
});

test("the phase gets one correction turn even when the hook still asks after it", async () => {
  const harness = await continuationHarness({
    first: committing("first"),
    resumed: () => ({ stdout: implemented("second") }),
    corrected: () => ({ stdout: implemented("third") }),
  });
  let consulted = 0;
  harness.context.extraCorrection = () => {
    consulted += 1;
    return { prompt: PROMPT };
  };
  try {
    const result = await run(harness);
    assert.equal(result.summary, "second");
    assert.deepEqual(prompts(harness), [PROMPT]);
    assert.equal(consulted, 1);
  } finally {
    await harness.cleanup();
  }
});

for (const [kind, stdout] of [
  // A committed change that carries no pull request text.
  ["pr-text", implemented("first")],
  // Unusable on the first turn and again after the Continuation.
  ["invalid-result", block('{"result":"implemented"')],
] as const)
  test(`a ${kind} problem takes the correction turn, and the hook is not consulted`, async () => {
    const harness = await continuationHarness({
      first: ({ moveHead, committed }) => {
        moveHead();
        return { stdout, commits: [{ sha: committed }] };
      },
      resumed: () => ({ stdout }),
      corrected: () => ({ stdout }),
    });
    harness.context.requirePullRequestText = true;
    let consulted = 0;
    harness.context.extraCorrection = () => {
      consulted += 1;
      return { prompt: PROMPT };
    };
    try {
      // The invalid result never becomes usable, so that phase rejects.
      await run(harness).catch(() => {});
      assert.equal((harness.corrections.at(-1) as { kind: string }).kind, kind);
      assert.equal(prompts(harness).includes(PROMPT), false);
      assert.equal(consulted, 0);
    } finally {
      await harness.cleanup();
    }
  });

test("an addendum is added to the prompt of a pull request text correction, which stays the one turn", async () => {
  const harness = await continuationHarness({
    first: ({ moveHead, committed }) => {
      moveHead();
      return { stdout: implemented("first"), commits: [{ sha: committed }] };
    },
    resumed: () => ({ stdout: implemented("second") }),
  });
  harness.context.requirePullRequestText = true;
  harness.context.correctionAddendum = () => "Also add the audit.";
  try {
    await run(harness);
    assert.equal(prompts(harness).length, 1);
    assert.match(
      prompts(harness)[0]!,
      /pull request text .*\n\nAlso add the audit\.$/su,
    );
    assert.equal(
      (harness.corrections.at(-1) as { kind: string }).kind,
      "pr-text",
    );
  } finally {
    await harness.cleanup();
  }
});

test("the hook may answer asynchronously", async () => {
  const harness = await continuationHarness({
    first: committing("first"),
    resumed: () => ({ stdout: implemented("second") }),
  });
  harness.context.extraCorrection = async () => ({ prompt: PROMPT });
  try {
    const result = await run(harness);
    assert.equal(result.summary, "second");
    assert.deepEqual(prompts(harness), [PROMPT]);
  } finally {
    await harness.cleanup();
  }
});

// The hook's caller may record that its turn was spent, so it is only asked when there is a turn to spend.
test("a turn that cannot be resumed is not offered to the hook", async () => {
  // No `corrected` turn, so the resumed turn has no resume of its own.
  const harness = await continuationHarness({
    first: () => ({ stdout: "no result" }),
    resumed: ({ moveHead, committed }) => {
      moveHead();
      return { stdout: implemented("second"), commits: [{ sha: committed }] };
    },
  });
  let consulted = 0;
  harness.context.extraCorrection = () => {
    consulted += 1;
    return { prompt: PROMPT };
  };
  try {
    const result = await run(harness);
    assert.equal(result.summary, "second");
    assert.equal(consulted, 0);
  } finally {
    await harness.cleanup();
  }
});

// The extra correction only asks more of a result that was already usable, so a reply that cannot be used costs nothing.
for (const [reply, stdout] of [
  ["cannot be parsed", block('{"result":"implemented"')],
  ["has no result block", "no result"],
  ["drops the pull request text after a commit", implemented("second")],
] as const)
  test(`a reply that ${reply} leaves the result the hook was asked about`, async () => {
    const harness = await continuationHarness({
      first: ({ moveHead, committed }) => {
        moveHead();
        return {
          stdout: block(
            JSON.stringify({
              result: "implemented",
              summary: "first",
              ...prTextFields,
            }),
          ),
          commits: [{ sha: committed }],
        };
      },
      resumed: () => ({ stdout }),
    });
    harness.context.requirePullRequestText = true;
    let unusable = 0;
    harness.context.extraCorrection = () => ({
      prompt: PROMPT,
      onUnusableReply: () => {
        unusable += 1;
      },
    });
    try {
      const result = await run(harness);
      assert.equal(result.summary, "first");
      assert.equal(result.prSummary, prTextFields.prSummary);
      assert.equal(unusable, 1);
      assert.deepEqual(harness.corrections.at(-1), {
        kind: "extra",
        reason:
          "the phase asked for a follow-up; its reply could not be used, so the earlier result stands",
        evidence: [
          "evidence/check-retention-test/implementation-attempt-001-1.json",
          "evidence/check-retention-test/implementation-attempt-001-2.json",
        ],
      });
    } finally {
      await harness.cleanup();
    }
  });

// A follow-up turn that fails (not just one whose reply is unusable) costs the usable result nothing either, unless it
// left something on the branch or the run was stopped.
const FAILED_REASON =
  "the phase asked for a follow-up; the follow-up turn failed, so the earlier result stands";

// Sandcastle's error for a model process that has exited: `AgentError`.
const exited = (message: string) =>
  Object.assign(new Error(message), { name: "AgentError" });

const failingFollowUp = async (
  setup: (harness: Harness) => void = () => {},
  resumed: (helpers: { moveHead: () => void }) => never = () => {
    throw exited("resume crashed with sk-live-SECRET123");
  },
) => {
  const harness = await continuationHarness({
    first: committing("first"),
    resumed,
  });
  let unusable = 0;
  harness.context.extraCorrection = () => ({
    prompt: PROMPT,
    onUnusableReply: () => {
      unusable += 1;
    },
  });
  setup(harness);
  return { harness, unusable: () => unusable };
};

test("a follow-up turn that rejects leaves the earlier result, flags the gaps and records why", async () => {
  const { harness, unusable } = await failingFollowUp();
  try {
    const result = await run(harness);
    assert.equal(result.summary, "first");
    assert.equal(unusable(), 1);
    const recorded = harness.corrections.at(-1);
    assert.deepEqual(recorded, {
      kind: "extra",
      reason: FAILED_REASON,
      evidence: [
        "evidence/check-retention-test/implementation-attempt-001-1.json",
        "evidence/check-retention-test/implementation-attempt-001-2.json",
      ],
    });
    assert.doesNotMatch(JSON.stringify(recorded), /SECRET123/u);
  } finally {
    await harness.cleanup();
  }
});

test("a follow-up turn that rejects after the run's signal aborted rethrows the abort error", async () => {
  const controller = new AbortController();
  const abort = new Error("deadline reached");
  const { harness } = await failingFollowUp(
    (h) => {
      (h.context as { signal?: AbortSignal }).signal = controller.signal;
    },
    () => {
      controller.abort(abort);
      throw abort;
    },
  );
  try {
    await assert.rejects(run(harness), (error) => error === abort);
  } finally {
    await harness.cleanup();
  }
});

test("a follow-up turn that timed out still fails the phase, since its process may still be writing", async () => {
  const { harness, unusable } = await failingFollowUp(undefined, () => {
    throw Object.assign(new Error("Agent idle for 600 seconds"), {
      name: "AgentIdleTimeoutError",
    });
  });
  try {
    await assert.rejects(
      run(harness),
      /Resuming the model for a correction turn failed/u,
    );
    assert.equal(unusable(), 0);
  } finally {
    await harness.cleanup();
  }
});

test("a deadline that passes while the branch is read after a failed follow-up is not swallowed", async () => {
  const controller = new AbortController();
  const abort = new Error("deadline reached");
  const { harness, unusable } = await failingFollowUp(
    (h) => {
      (h.context as { signal?: AbortSignal }).signal = controller.signal;
    },
    () => {
      const exec = harness.sandbox.exec;
      harness.sandbox.exec = async (command, options) => {
        controller.abort(abort);
        return await exec(command, options);
      };
      throw exited("resume crashed");
    },
  );
  try {
    await assert.rejects(run(harness), (error) => error === abort);
    assert.equal(unusable(), 0);
  } finally {
    await harness.cleanup();
  }
});

for (const [name, setup] of [
  [
    "a commit",
    (h: Harness) => {
      h.sandbox.head = "8".repeat(40);
    },
  ],
  [
    "an uncommitted change",
    (h: Harness) => {
      h.sandbox.status = " M file.ts";
    },
  ],
] as const)
  test(`a follow-up turn that rejects after leaving ${name} still fails the phase`, async () => {
    const { harness, unusable } = await failingFollowUp(undefined, () => {
      setup(harness);
      throw exited("resume crashed");
    });
    try {
      await assert.rejects(
        run(harness),
        /Resuming the model for a correction turn failed/u,
      );
      assert.equal(unusable(), 0);
    } finally {
      await harness.cleanup();
    }
  });

test("a follow-up turn that rejects while the branch cannot be read still fails the phase", async () => {
  const { harness, unusable } = await failingFollowUp(undefined, () => {
    const exec = harness.sandbox.exec;
    harness.sandbox.exec = async (command, options) => {
      if (command === "git rev-parse HEAD") throw new Error("git unreadable");
      return await exec(command, options);
    };
    throw exited("resume crashed");
  });
  try {
    await assert.rejects(
      run(harness),
      /Resuming the model for a correction turn failed/u,
    );
    assert.equal(unusable(), 0);
  } finally {
    await harness.cleanup();
  }
});

for (const [kind, stdout] of [
  ["pr-text", implemented("first")],
  ["invalid-result", block('{"result":"implemented"')],
] as const)
  test(`a needed ${kind} correction whose turn rejects still fails the phase`, async () => {
    const harness = await continuationHarness({
      first: ({ moveHead, committed }) => {
        moveHead();
        return { stdout, commits: [{ sha: committed }] };
      },
      // The invalid result is first met by the Continuation, whose reply is still invalid; the correction turn follows.
      resumed: () => {
        if (kind === "pr-text") throw new Error("resume crashed");
        return { stdout };
      },
      corrected: () => {
        throw new Error("resume crashed");
      },
    });
    harness.context.requirePullRequestText = true;
    try {
      await assert.rejects(
        run(harness),
        /Resuming the model for a correction turn failed/u,
      );
    } finally {
      await harness.cleanup();
    }
  });
