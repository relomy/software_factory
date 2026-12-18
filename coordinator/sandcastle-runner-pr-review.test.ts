// The turns of a pull request review (ADR 0019): a prose review with no result schema, the list of its findings, and,
// for a confirmed finding, a fix turn, all in one resumed session. Fake model turns; no real model.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";
import type { PhaseContext } from "./run-task-types.ts";

const FIXED = "9".repeat(40);
const REWRITTEN = "8".repeat(40);
const OLDER = "7".repeat(40);
const PROSE =
  "Reviewed. The retry loop never stops when the token is revoked (src/a.ts:12).";

const finding = (extra: Record<string, unknown> = {}) => ({
  axis: "spec",
  title: "Retry never stops",
  path: "src/a.ts",
  line: 12,
  body: "A revoked token retries forever.",
  severity: "required",
  confirmed: true,
  ...extra,
});
const list = (...findings: unknown[]) =>
  block(JSON.stringify({ result: "reviewed", findings }));
const fixed = (...outcomes: unknown[]) =>
  block(JSON.stringify({ result: "fixed", outcomes }));

type PrintingAgent = Parameters<ModelTurn>[0]["agent"] & {
  name: string;
  parseStreamLine: (line: string) => Array<{ type: string; text?: string }>;
  buildPrintCommand: (options: {
    prompt: string;
    dangerouslySkipPermissions: boolean;
  }) => {
    command: string;
  };
};

interface Script {
  prose?: string;
  // The messages the first turn sends, as the provider's stream reports them; the last is its final message. The turn's
  // `stdout` is then all of them joined, as Sandcastle joins them.
  messages?: string[];
  // A stream line the provider prints after its last message.
  lastLine?: string;
  provider?: "claude" | "codex";
  // The replies of the turns after the first, in order; a function runs inside the turn.
  replies: Array<
    | string
    | ((
        moveHead: (to?: string) => void,
        status: (value: string) => void,
      ) => string | Error)
  >;
}

// What `git rev-list <from>..<to>` prints: FIXED follows the reviewed head, REWRITTEN replaced it, OLDER came before it.
function history(range: string, reviewed: string) {
  const answers: Record<string, string> = {
    [`${reviewed}..${FIXED}`]: FIXED,
    [`${reviewed}..${REWRITTEN}`]: REWRITTEN,
    [`${REWRITTEN}..${reviewed}`]: reviewed,
    [`${OLDER}..${reviewed}`]: reviewed,
  };
  return answers[range] ? `${answers[range]}\n` : "";
}

// The stream lines a provider prints for a turn that sends `messages`; the last is the final message.
function streamLines(name: string, messages: string[]) {
  if (name === "codex")
    return messages.map((text) =>
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text },
      }),
    );
  return [
    ...messages.map((text) =>
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text }] },
      }),
    ),
    JSON.stringify({ type: "result", result: messages.at(-1) }),
  ];
}

// What makes the harness run Claude instead of its default, Codex: the model, and a token file that holds no token.
async function claudeOptions() {
  const directory = await mkdtemp(join(tmpdir(), "factory-claude-token-"));
  const claudeTokenFile = join(directory, "token");
  await writeFile(claudeTokenFile, "not-a-real-token", { mode: 0o600 });
  return {
    options: {
      model: "sonnet",
      modelSelection: { provider: "claude", model: "sonnet" },
      codexHome: undefined,
      claudeTokenFile,
    },
    remove: () => rm(directory, { recursive: true, force: true }),
  };
}

async function reviewHarness({
  prose = PROSE,
  messages,
  lastLine,
  provider = "codex",
  replies,
}: Script) {
  const claude = provider === "claude" ? await claudeOptions() : undefined;
  const prompts: string[] = [];
  const agents: string[] = [];
  const order: string[] = [];
  const turn = (stdout: string, remaining: Script["replies"]): object => ({
    stdout,
    commits: [],
    iterations: [{ sessionId: "sess-1" }],
    resume: async (prompt: string) => {
      prompts.push(prompt);
      order.push(prompts.length === 1 ? "list" : `resume-${prompts.length}`);
      const next = remaining[0];
      if (next === undefined) throw new Error("no turn scripted");
      const reply =
        typeof next === "function"
          ? next(moveHead, (value) => {
              harness.sandbox.status = value;
            })
          : next;
      if (reply instanceof Error)
        throw Object.assign(reply, { name: "AgentError" });
      return turn(reply, remaining.slice(1));
    },
  });
  const harness = await agentPhaseHarness(
    (async (options: Parameters<ModelTurn>[0]) => {
      agents.push(
        (options.agent as PrintingAgent).buildPrintCommand({
          prompt: "P",
          dangerouslySkipPermissions: true,
        }).command,
      );
      agents.push(await readFile(options.promptFile, "utf8"));
      if (!messages) return turn(prose, replies);
      const agent = options.agent as PrintingAgent;
      const texts = [
        ...streamLines(provider, messages),
        ...(lastLine ? [lastLine] : []),
      ].flatMap((line) =>
        agent
          .parseStreamLine(line)
          .filter((event) => event.type === "text")
          .map((event) => event.text),
      );
      return turn(texts.join(""), replies);
    }) as ModelTurn,
    claude?.options,
  );
  const moveHead = (to = FIXED) => {
    harness.sandbox.head = to;
  };
  const commands: string[] = [];
  harness.state.probeResult = (command) => {
    commands.push(command);
    if (command.startsWith("git rev-list"))
      return {
        exitCode: 0,
        stdout: history(command.split(" ").at(-1)!, harness.head),
        stderr: "",
      };
    if (command.startsWith("git reset --hard")) {
      harness.sandbox.head = harness.head;
      harness.sandbox.status = "";
    }
    return { exitCode: 0, stdout: "factory-heredoc-probe\n", stderr: "" };
  };
  const lists: unknown[] = [];
  const discards: unknown[] = [];
  const context = {
    ...harness.context,
    prReview: true,
    recordReviewList: async (saved: unknown) => {
      order.push("list-saved");
      lists.push(saved);
    },
    recordReviewDiscard: async (discarded: unknown) => {
      discards.push(discarded);
    },
  };
  const run = async (signal?: AbortSignal, extra: Partial<PhaseContext> = {}) =>
    (await harness.runner.run("review", {
      ...context,
      ...extra,
      ...(signal ? { signal } : {}),
    } as never)) as Record<string, unknown>;
  return Object.assign(harness, {
    prompts,
    agents,
    order,
    commands,
    lists,
    discards,
    run,
    moveHead,
    removeToken: claude?.remove,
  });
}

type Harness = Awaited<ReturnType<typeof reviewHarness>>;
const dispositions = (result: Record<string, unknown>) =>
  (result.findings as Array<{ disposition: string }>).map(
    (item) => item.disposition,
  );
const withHarness = async (
  script: Script,
  body: (harness: Harness) => Promise<void>,
) => {
  const harness = await reviewHarness(script);
  try {
    await body(harness);
  } finally {
    await harness.cleanup();
    await harness.removeToken?.();
  }
};

test("the first turn is prose with no result schema, and the first two prompts never mention fixing", () =>
  withHarness(
    { replies: [list(finding({ confirmed: false }))] },
    async (harness) => {
      const result = await harness.run();
      assert.doesNotMatch(harness.agents[0]!, /output-schema|json-schema/u);
      assert.match(
        harness.agents[1]!,
        /Review this change\. Your job is to find what is wrong with it\./u,
      );
      assert.doesNotMatch(
        harness.agents[1]!,
        /Now fix|Commit each fix|confirmedFindings/iu,
      );
      assert.doesNotMatch(harness.prompts[0]!, /\bfix|commit|push/iu);
      assert.equal(result.result, "reviewed");
      assert.equal(result.prReview, true);
      assert.equal(result.details, PROSE);
    },
  ));

test("a finding that is not confirmed is never fixed, and a required one is saved as optional", () =>
  withHarness(
    { replies: [list(finding({ confirmed: false }))] },
    async (harness) => {
      const result = await harness.run();
      assert.equal(harness.prompts.length, 1);
      assert.deepEqual(harness.lists, []);
      const [saved] = result.findings as Array<Record<string, unknown>>;
      assert.equal(saved!.severity, "optional");
      assert.equal(saved!.confirmed, false);
      assert.equal(saved!.disposition, "unresolved");
    },
  ));

test("a confirmed finding is saved before the fix turn runs, and the fix turn gets only the confirmed findings", () =>
  withHarness(
    {
      replies: [
        list(finding(), finding({ title: "Just a hunch", confirmed: false })),
        (moveHead) => {
          moveHead();
          return fixed({ number: 1, status: "fixed", commit: FIXED });
        },
      ],
    },
    async (harness) => {
      const result = await harness.run();
      assert.deepEqual(harness.order.slice(0, 3), [
        "list",
        "list-saved",
        "resume-2",
      ]);
      assert.equal(harness.lists.length, 1);
      assert.match(
        harness.prompts[1]!,
        /Now fix the confirmed findings listed below/u,
      );
      assert.match(
        harness.prompts[1]!,
        /1\. \[required, spec\] Retry never stops/u,
      );
      assert.doesNotMatch(harness.prompts[1]!, /Just a hunch/u);
      assert.deepEqual(dispositions(result), ["fixed", "unresolved"]);
      assert.equal(result.head, FIXED);
      assert.equal(
        (result.findings as Array<{ commit?: string }>)[0]!.commit,
        FIXED,
      );
    },
  ));

test("a fix reply that drops a finding leaves it unresolved, and one that adds a finding has the addition ignored", () =>
  withHarness(
    {
      replies: [
        list(finding(), finding({ title: "Second", line: 30 })),
        (moveHead) => {
          moveHead();
          return fixed(
            { number: 1, status: "fixed" },
            { number: 7, status: "fixed", reason: "invented" },
          );
        },
      ],
    },
    async (harness) => {
      const result = await harness.run();
      assert.equal((result.findings as unknown[]).length, 2);
      assert.deepEqual(dispositions(result), ["fixed", "unresolved"]);
      assert.equal(
        (result.findings as Array<{ reason?: string }>)[1]!.reason,
        "The fix turn did not report on it.",
      );
    },
  ));

test("a fix turn that leaves the finding unresolved keeps the reason and discards a commit that fixed nothing", () =>
  withHarness(
    {
      replies: [
        list(finding()),
        (moveHead) => {
          moveHead();
          return fixed({
            number: 1,
            status: "unresolved",
            reason: "Needs a product decision.",
          });
        },
      ],
    },
    async (harness) => {
      const result = await harness.run();
      assert.deepEqual(dispositions(result), ["unresolved"]);
      assert.equal(
        (result.findings as Array<{ reason?: string }>)[0]!.reason,
        "Needs a product decision.",
      );
      assert.equal(result.head, harness.head);
      assert.ok(harness.commands.includes(`git reset --hard ${harness.head}`));
    },
  ));

for (const [name, reply] of [
  ["fails", new Error("the model crashed")],
  ["gives an unusable reply", "no result at all"],
] as const)
  test(`a fix turn that ${name} has its commits discarded and every finding unresolved`, () =>
    withHarness(
      {
        replies: [
          list(finding()),
          (moveHead) => {
            moveHead();
            return reply;
          },
        ],
      },
      async (harness) => {
        const result = await harness.run();
        assert.deepEqual(dispositions(result), ["unresolved"]);
        assert.match(
          (result.findings as Array<{ reason?: string }>)[0]!.reason!,
          /Its changes were discarded\./u,
        );
        assert.equal(result.head, harness.head);
        assert.ok(
          harness.commands.includes(`git reset --hard ${harness.head}`),
        );
        assert.equal(harness.discards.length, 1);
      },
    ));

test("the run's own abort during the fix turn ends the phase instead of leaving the findings unresolved", () => {
  const controller = new AbortController();
  return withHarness(
    {
      replies: [
        list(finding()),
        () => {
          controller.abort();
          return new Error("aborted");
        },
      ],
    },
    async (current) => {
      await assert.rejects(current.run(controller.signal));
    },
  );
});

test("a fix turn that leaves uncommitted changes has its commits discarded", () =>
  withHarness(
    {
      replies: [
        list(finding()),
        (moveHead, status) => {
          moveHead();
          status(" M src/a.ts");
          return fixed({ number: 1, status: "fixed" });
        },
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.deepEqual(dispositions(result), ["unresolved"]);
      assert.match(
        (result.findings as Array<{ reason?: string }>)[0]!.reason!,
        /uncommitted changes/u,
      );
      assert.equal(result.head, current.head);
    },
  ));

test("a commit or changed file the first two turns leave is discarded before the fix turn, and the discard is recorded", () =>
  withHarness(
    {
      replies: [
        (moveHead, status) => {
          moveHead();
          status("?? scratch.txt");
          return list(finding({ confirmed: false }));
        },
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.deepEqual(current.discards, [
        { commits: [FIXED], files: ["scratch.txt"], after: "review" },
      ]);
      assert.equal(result.head, current.head);
      assert.ok(current.commands.includes("git clean -fd"));
    },
  ));

test("a list that is unusable after its correction fails the phase and keeps the first turn's prose", () =>
  withHarness(
    { replies: ["not a block", "still not a block"] },
    async (current) => {
      await assert.rejects(current.run());
      assert.equal(current.prompts.length, 2);
      assert.match(current.prompts[1]!, /list of findings could not be used/u);
      const work = current.evidence.flatMap((item) => JSON.stringify(item));
      assert.ok(work.length > 0);
    },
  ));

test("a list that cannot be read the first time is corrected once in the same session", () =>
  withHarness({ replies: ["no block", list()] }, async (current) => {
    const result = await current.run();
    assert.equal(result.result, "reviewed");
    assert.deepEqual(result.findings, []);
    assert.equal(current.prompts.length, 2);
  }));

test("a review that could not be made at all is blocked", () =>
  withHarness(
    {
      replies: [
        block(
          JSON.stringify({ result: "blocked", blocker: "No diff to read" }),
        ),
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.equal(result.result, "blocked");
      assert.equal(result.blocker, "No diff to read");
      assert.equal(result.details, PROSE);
    },
  ));

test("a first turn that wrote nothing is not a clean review", () =>
  withHarness({ prose: " \n", replies: [list()] }, async (current) => {
    await assert.rejects(current.run(), /wrote no review/u);
    assert.equal(current.prompts.length, 0);
  }));

test("a fix turn that rewrites the reviewed commits has its changes discarded", () =>
  withHarness(
    {
      replies: [
        list(finding()),
        (moveHead) => {
          moveHead(REWRITTEN);
          return fixed({ number: 1, status: "fixed" });
        },
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.deepEqual(dispositions(result), ["unresolved"]);
      assert.match(
        (result.findings as Array<{ reason?: string }>)[0]!.reason!,
        /rewrote the reviewed commits/u,
      );
      assert.equal(result.head, current.head);
    },
  ));

test("a review that leaves an older commit checked out is put back on the reviewed head", () =>
  withHarness(
    {
      replies: [
        (moveHead) => {
          moveHead(OLDER);
          return list();
        },
      ],
    },
    async (current) => {
      const result = await current.run();
      assert.equal(result.head, current.head);
      assert.equal(current.discards.length, 1);
    },
  ));

test("what the first two turns leave is discarded when the list is unusable too", () =>
  withHarness(
    {
      replies: [
        (moveHead) => {
          moveHead();
          return "not a block";
        },
        "still not a block",
      ],
    },
    async (current) => {
      await assert.rejects(current.run());
      assert.equal(current.sandbox.head, current.head);
    },
  ));

test("the screenshot follow-up asks only for the screenshots, not for a result", () =>
  withHarness({ replies: ["Saved two.", list()] }, async (current) => {
    await current.run(undefined, {
      extraCorrection: async () => ({
        prompt: "Take them, then give one complete result.",
        capturePrompt: "Take them.",
      }),
    });
    assert.equal(current.prompts[0], "Take them.");
  }));

for (const provider of ["claude", "codex"] as const) {
  test(`${provider}: a first turn that sends working messages posts only its final message, and the list turn resumes the same session`, () =>
    withHarness(
      {
        provider,
        messages: [
          "I'm adding a temporary log line to the fake.",
          "Now running the focused test.",
          PROSE,
        ],
        replies: [list(finding({ confirmed: false }))],
      },
      async (harness) => {
        const result = await harness.run();
        assert.equal(result.details, PROSE);
        assert.equal(harness.prompts.length, 1);
        assert.match(
          harness.prompts[0]!,
          /List the findings you already wrote/u,
        );
      },
    ));

  test(`${provider}: a first turn with working messages and no final message fails the phase`, () =>
    withHarness(
      {
        provider,
        messages: ["I'm adding a temporary log line to the fake.", ""],
        replies: [list()],
      },
      async (harness) => {
        await assert.rejects(harness.run(), /wrote no review/u);
        assert.equal(harness.prompts.length, 0);
      },
    ));
}

test("codex: an error line after the final message does not replace the review", () =>
  withHarness(
    {
      messages: ["Now running the focused test.", PROSE],
      lastLine: JSON.stringify({
        type: "error",
        message: "Reconnecting... 2/5",
      }),
      replies: [list(finding({ confirmed: false }))],
    },
    async (harness) => {
      assert.equal((await harness.run()).details, PROSE);
    },
  ));
