// The implement run's review starts with a standards review in its own session (ADR 0020): prose with no result
// schema, read-only, then the review session with the standards review's final message as data. Fake model turns.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness, PROVIDERS } from "./agent-phase-harness.ts";
import type { Provider } from "./agent-phase-harness.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";

const MOVED = "9".repeat(40);
const ANSWER = "1. Rule A holds.\n\nStandards: CHANGES REQUESTED";
const REVIEWED = { result: "reviewed", findings: [] };
const block = (value: unknown) =>
  `<factory-result>${JSON.stringify(value)}</factory-result>`;

type Options = Parameters<ModelTurn>[0];
type PrintingAgent = Options["agent"] & {
  buildPrintCommand: (options: {
    prompt: string;
    dangerouslySkipPermissions: boolean;
  }) => { command: string };
};

interface Call {
  name: string;
  command: string;
  promptFile: string;
  template: string;
  promptArgs: Record<string, string>;
  rawLog: string;
}

type Standards = string | ((moveHead: () => void) => string | Error);

async function standardsHarness({
  provider = "claude",
  standards,
  noStandardsFile = false,
}: {
  provider?: Provider;
  standards: Standards;
  noStandardsFile?: boolean;
}) {
  const calls: Call[] = [];
  // What the review's later turns were asked: its check, then its findings.
  const prompts: string[] = [];
  const turn = (stdout: string, replies: string[]): object => ({
    stdout,
    commits: [],
    iterations: [{ sessionId: "sess-review" }],
    resume: async (prompt: string) => {
      prompts.push(prompt);
      return turn(replies.shift() ?? block(REVIEWED), replies);
    },
  });
  const harness = await agentPhaseHarness(
    (async (options: Options & { resumeSession?: string; prompt?: string }) => {
      // A pull request review resumes its session through `sandbox.run`.
      if (options.resumeSession !== undefined) {
        prompts.push(options.prompt!);
        return turn(block(REVIEWED), []);
      }
      const promptFile = options.promptFile;
      calls.push({
        name: options.name,
        command: (options.agent as PrintingAgent).buildPrintCommand({
          prompt: "P",
          dangerouslySkipPermissions: true,
        }).command,
        promptFile,
        template: await readFile(promptFile, "utf8"),
        promptArgs: options.promptArgs,
        rawLog: options.logging.path,
      });
      if (options.name === "factory-standards-review") {
        const reply =
          typeof standards === "function"
            ? standards(() => {
                harness.sandbox.head = MOVED;
                harness.sandbox.status = "?? stray.txt";
              })
            : standards;
        if (reply instanceof Error) throw reply;
        return {
          stdout: reply,
          commits: [],
          iterations: [{ sessionId: "sess-standards" }],
        };
      }
      return turn("1. Points the issue asks for.", ["Every point is met."]);
    }) as ModelTurn,
    { provider, scriptedStandards: true },
  );
  const commands: string[] = [];
  harness.state.probeResult = (command) => {
    commands.push(command);
    if (command.startsWith("git show HEAD:CODING_STANDARDS.md"))
      return {
        exitCode: 0,
        stdout: noStandardsFile ? "" : "# Rules\n- Rule A.\n",
        stderr: "",
      };
    if (command.startsWith("git rev-list"))
      return { exitCode: 0, stdout: `${MOVED}\n`, stderr: "" };
    if (command.startsWith("git reset --hard")) {
      harness.sandbox.head = harness.head;
      harness.sandbox.status = "";
    }
    return { exitCode: 0, stdout: "factory-heredoc-probe\n", stderr: "" };
  };
  const recorded: unknown[] = [];
  const discards: unknown[] = [];
  const run = async (extra: Record<string, unknown> = {}) =>
    (await harness.runner.run(
      "review",
      phaseContext(harness.head, {
        captureEvidence: harness.context.captureEvidence,
        recordStandardsReview: async (record: unknown) => {
          recorded.push(record);
        },
        recordReviewDiscard: async (discarded: unknown) => {
          discards.push(discarded);
        },
        ...extra,
      } as never),
    )) as Record<string, unknown>;
  return Object.assign(harness, {
    calls,
    prompts,
    commands,
    recorded,
    discards,
    run,
  });
}

const withHarness = async (
  script: Parameters<typeof standardsHarness>[0],
  body: (
    harness: Awaited<ReturnType<typeof standardsHarness>>,
  ) => Promise<void>,
) => {
  const harness = await standardsHarness(script);
  try {
    await body(harness);
  } finally {
    await harness.cleanup();
  }
};

for (const provider of PROVIDERS) {
  test(`${provider}: the standards session runs before the review, and neither has a result schema`, () =>
    withHarness({ provider, standards: ANSWER }, async (harness) => {
      const result = await harness.run();
      assert.equal(result.result, "reviewed");
      assert.deepEqual(
        harness.calls.map((call) => call.name),
        ["factory-standards-review", "factory-review"],
      );
      const [standards, review] = harness.calls;
      assert.match(standards!.promptFile, /standards-review\.md$/u);
      assert.doesNotMatch(standards!.command, /json-schema|output-schema/u);
      assert.match(review!.promptFile, /implement-review-list\.md$/u);
      assert.doesNotMatch(review!.command, /json-schema|output-schema/u);
      assert.deepEqual(Object.keys(standards!.promptArgs).sort(), [
        "baseCommit",
        "repositoryNotice",
      ]);
    }));

  test(`${provider}: the standards session is given the run's base commit, which the review's first prompt does not name`, () =>
    withHarness({ provider, standards: ANSWER }, async (harness) => {
      await harness.run();
      const [standards, review] = harness.calls;
      assert.doesNotMatch(review!.template, /baseCommit/u);
      assert.match(standards!.promptArgs.baseCommit ?? "", /^[0-9a-f]{40}$/u);
    }));

  test(`${provider}: the findings prompt holds the standards review's final message, and neither it nor the first prompt the pasted standards or the smell list`, () =>
    withHarness({ provider, standards: ANSWER }, async (harness) => {
      await harness.run();
      const review = harness.calls[1]!;
      // The first prompt holds the issue alone; the findings turn is given the standards review.
      assert.equal(review.promptArgs.standardsReview, ANSWER);
      assert.doesNotMatch(review.template, /standardsReview/u);
      assert.match(
        harness.prompts[1]!,
        /<standards-review>\n1\. Rule A holds\.\n\nStandards: CHANGES REQUESTED\n<\/standards-review>/u,
      );
      assert.doesNotMatch(
        harness.prompts[1]!,
        /Mysterious Name|Shotgun Surgery/u,
      );
      assert.doesNotMatch(review.template, /Mysterious Name|Shotgun Surgery/u);
      assert.match(harness.calls[0]!.template, /Mysterious Name/u);
    }));
}

test("a commit, an edit or an untracked file the standards session leaves is discarded before the review, and recorded", () =>
  withHarness(
    {
      standards: (moveHead) => {
        moveHead();
        return ANSWER;
      },
    },
    async (harness) => {
      const result = await harness.run();
      assert.equal(result.result, "reviewed");
      assert.ok(harness.commands.includes(`git reset --hard ${harness.head}`));
      assert.deepEqual(harness.discards, [
        { commits: [MOVED], files: ["stray.txt"], after: "standards" },
      ]);
      assert.equal(harness.sandbox.head, harness.head);
    },
  ));

for (const [label, standards] of [
  ["an error", new Error("the model failed")],
  [
    "a timeout",
    Object.assign(new Error("idle"), { name: "AgentIdleTimeoutError" }),
  ],
  ["an empty answer", "  \n"],
] as Array<[string, Standards]>)
  test(`${label} in the standards session does not fail the run: the review is told there is no standards review`, () =>
    withHarness({ standards }, async (harness) => {
      const result = await harness.run();
      assert.equal(result.result, "reviewed");
      assert.equal(harness.calls.length, 2);
      assert.match(harness.prompts[1]!, /No standards review is available/u);
      // The findings turn runs no commands, so the notice asks for no reading.
      assert.doesNotMatch(harness.prompts[1]!, /read `CODING_STANDARDS\.md`/u);
      assert.deepEqual(harness.recorded, [{ ran: false }]);
    }));

test("the run's abort during the standards session ends the phase", async () => {
  const controller = new AbortController();
  await withHarness(
    {
      standards: () => {
        controller.abort(new Error("deadline"));
        return new Error("aborted");
      },
    },
    async (harness) => {
      await assert.rejects(harness.run({ signal: controller.signal }));
      assert.deepEqual(
        harness.calls.map((call) => call.name),
        ["factory-standards-review"],
      );
      assert.deepEqual(harness.recorded, []);
    },
  );
});

test("the standards review is recorded with its verdict, and its session's evidence is marked", () =>
  withHarness({ standards: ANSWER }, async (harness) => {
    await harness.run();
    assert.deepEqual(harness.recorded, [
      { ran: true, verdict: "CHANGES REQUESTED", text: ANSWER },
    ]);
    assert.equal(harness.standardsEvidence.length, 1);
  }));

test("the standards session's raw output is kept under its own name", () =>
  withHarness({ standards: ANSWER }, async (harness) => {
    await harness.run();
    assert.match(harness.calls[0]!.rawLog, /-review-1-standards\.raw\.log$/u);
    assert.doesNotMatch(harness.calls[1]!.rawLog, /-standards\.raw\.log$/u);
  }));

test("a repository with no CODING_STANDARDS.md still gets the session, with one line saying so", () =>
  withHarness(
    { standards: "Standards: PASS", noStandardsFile: true },
    async (harness) => {
      await harness.run();
      assert.equal(harness.calls.length, 2);
      assert.match(
        harness.calls[0]!.promptArgs.repositoryNotice!,
        /no `CODING_STANDARDS\.md`.*steps 2, 5 and 6.*`Standards: PASS`/su,
      );
    },
  ));

test("a pull request review starts no standards session", async () => {
  const harness = await standardsHarness({ standards: ANSWER });
  try {
    await harness.run({ prReview: true });
    assert.ok(
      harness.calls.every((call) => call.name !== "factory-standards-review"),
    );
  } finally {
    await harness.cleanup();
  }
});

for (const provider of PROVIDERS)
  test(`${provider}: a standards session's error file is named apart from the review's, so neither overwrites the other`, () =>
    withHarness(
      { provider, standards: () => new Error("the model failed") },
      async (harness) => {
        await harness.run();
        const files = (
          await readdir(join(harness.runtimeDirectory, "diagnostics"))
        ).filter((name) => /-(?:native|model)-error\.txt$/u.test(name));
        assert.ok(files.length > 0, "the failure left an error file");
        for (const name of files) assert.match(name, /-review-standards-1-/u);
      },
    ));

test("a verdict line with words after it still gives the verdict", () =>
  withHarness(
    { standards: "1. Rule A holds.\n\n**Standards: PASS** (no breaches)" },
    async (harness) => {
      await harness.run();
      assert.equal(
        (harness.recorded[0] as { verdict?: string }).verdict,
        "PASS",
      );
    },
  ));

test("the Claude token the session printed is not in the standards review the run records", () =>
  withHarness(
    { standards: "It saw not-a-real-token in its env.\nStandards: PASS" },
    async (harness) => {
      assert.equal(harness.claudeToken, "not-a-real-token");
      await harness.run();
      const [record] = harness.recorded as Array<{ text: string }>;
      assert.doesNotMatch(record!.text, /not-a-real-token/u);
      assert.match(record!.text, /Standards: PASS/u);
    },
  ));
