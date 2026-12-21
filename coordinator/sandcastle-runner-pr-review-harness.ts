// The fake review session the pull request review's turn tests share (ADR 0019): scripted replies for the turns after
// the first, a fake worktree head and what the runner records. Fake model turns; no real model.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { readFile } from "node:fs/promises";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import type { Provider } from "./agent-phase-harness.ts";
import {
  claudeAssistantText,
  claudeResult,
  codexAgentMessage,
} from "./provider-stream-fixtures.ts";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";
import type { PhaseContext } from "./run-task-types.ts";

// The result schema a launch command names, read while its file still exists: Claude takes it inline, Codex by a file in
// the agent's temporary directory. Undefined when the command names none.
async function schemaOf(command: string): Promise<unknown> {
  const inline = command.match(/ '--json-schema' '(.*)'$/u)?.[1];
  if (inline !== undefined) return JSON.parse(inline) as unknown;
  const file = command.match(/ '--output-schema' '([^']*)'(?: -)?$/u)?.[1];
  return file
    ? (JSON.parse(await readFile(file, "utf8")) as unknown)
    : undefined;
}

export const FIXED = "9".repeat(40);
export const REWRITTEN = "8".repeat(40);
export const OLDER = "7".repeat(40);
export const PROSE =
  "Reviewed. The retry loop never stops when the token is revoked (src/a.ts:12).";

export const finding = (extra: Record<string, unknown> = {}) => ({
  axis: "spec",
  title: "Retry never stops",
  path: "src/a.ts",
  line: 12,
  body: "A revoked token retries forever.",
  severity: "required",
  confirmed: true,
  ...extra,
});
export const list = (...findings: unknown[]) =>
  block(JSON.stringify({ result: "reviewed", findings }));
export const fixed = (...outcomes: unknown[]) =>
  block(JSON.stringify({ result: "fixed", outcomes }));

export const settled = (...outcomes: unknown[]) =>
  block(JSON.stringify({ result: "settled", outcomes }));
export const suspicion = (extra: Record<string, unknown> = {}) =>
  finding({ title: "A hunch", line: 30, confirmed: false, ...extra });

type PrintingAgent = Parameters<ModelTurn>[0]["agent"] & {
  name: string;
  parseStreamLine: (line: string) => Array<{ type: string; text?: string }>;
  buildPrintCommand: (options: {
    prompt: string;
    dangerouslySkipPermissions: boolean;
    resumeSession?: string;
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
  provider?: Provider;
  // A native sandbox: the runner makes its raw model logs private before the turns.
  native?: boolean;
  // The implement run's review (ADR 0021) rather than a pull request review: no `prReview` in the phase context.
  implement?: boolean;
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
function streamLines(provider: Provider, messages: string[]) {
  if (provider === "codex")
    return messages.map((text) => codexAgentMessage(text));
  return [
    ...messages.map((text) => claudeAssistantText(text)),
    claudeResult(messages.at(-1)!),
  ];
}

export async function reviewHarness({
  prose = PROSE,
  messages,
  lastLine,
  provider = "claude",
  native = false,
  implement = false,
  replies,
}: Script) {
  const prompts: string[] = [];
  const agents: string[] = [];
  const order: string[] = [];
  // One queue for the whole session: a reply is spent when its turn runs, even a turn that crashes.
  const queue = [...replies];
  // The launch command of each turn that resumed the session through `sandbox.run`, with its `resumeSession`.
  const viaResume: string[] = [];
  const resumed: Array<{
    command: string;
    sessionId: string;
    schema: unknown;
  }> = [];
  const answer = async (prompt: string) => {
    prompts.push(prompt);
    order.push(prompts.length === 1 ? "list" : `resume-${prompts.length}`);
    const next = queue.shift();
    if (next === undefined) throw new Error("no turn scripted");
    const reply =
      typeof next === "function"
        ? next(moveHead, (value) => {
            harness.sandbox.status = value;
          })
        : next;
    if (reply instanceof Error)
      throw Object.assign(reply, { name: "AgentError" });
    return turn(reply);
  };
  const turn = (stdout: string): object => ({
    stdout,
    commits: [],
    iterations: [{ sessionId: "sess-1" }],
    // Sandcastle's own `resume` keeps the first turn's launch flags: only the screenshot turn, and the implement run's
    // review, still use it.
    resume: async (prompt: string) => {
      viaResume.push(prompt);
      return answer(prompt);
    },
  });
  const harness = await agentPhaseHarness(
    (async (
      options: Parameters<ModelTurn>[0] & {
        prompt?: string;
        resumeSession?: string;
      },
    ) => {
      if (options.resumeSession !== undefined) {
        const command = (options.agent as PrintingAgent).buildPrintCommand({
          prompt: "P",
          dangerouslySkipPermissions: true,
          resumeSession: options.resumeSession,
        }).command;
        resumed.push({
          command,
          sessionId: options.resumeSession,
          schema: await schemaOf(command),
        });
        return answer(options.prompt!);
      }
      agents.push(
        (options.agent as PrintingAgent).buildPrintCommand({
          prompt: "P",
          dangerouslySkipPermissions: true,
        }).command,
      );
      agents.push(await readFile(options.promptFile, "utf8"));
      if (!messages) return turn(prose);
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
      return turn(texts.join(""));
    }) as ModelTurn,
    {
      provider,
      ...(native ? { requiresTerminationConfirmation: () => true } : {}),
    },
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
    ...(implement ? {} : { prReview: true }),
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
    resumed,
    viaResume,
    order,
    commands,
    lists,
    discards,
    run,
    moveHead,
  });
}

export type Harness = Awaited<ReturnType<typeof reviewHarness>>;
export const dispositions = (result: Record<string, unknown>) =>
  (result.findings as Array<{ disposition: string }>).map(
    (item) => item.disposition,
  );
export const withHarness = async (
  script: Script,
  body: (harness: Harness) => Promise<void>,
) => {
  const harness = await reviewHarness(script);
  try {
    await body(harness);
  } finally {
    await harness.cleanup();
  }
};
