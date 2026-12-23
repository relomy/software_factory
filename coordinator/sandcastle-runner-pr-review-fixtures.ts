// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// A pull request review driven through the runner with fake model turns and the coordinator's checks as a callback: the
// review's list, fix and repair turns, and what the checks say of each head. Shared by the tests of the fix checks and
// of the retake after a fix.
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import type { FixChecksRecord } from "./review-fix-checks.ts";
import type { PhaseContext } from "./run-task-types.ts";

export const FIXED = "9".repeat(40);
export const REPAIRED = "6".repeat(40);
export const FAILED_OUTPUT =
  "check-01 exited with code 1\n> npm run lint\nsrc/a.ts is too long";

export const finding = {
  axis: "spec",
  title: "Retry never stops",
  path: "src/a.ts",
  line: 12,
  body: "A revoked token retries forever.",
  severity: "required",
  confirmed: true,
};
export const LIST = block(
  JSON.stringify({ result: "reviewed", findings: [finding] }),
);
const FIX = block(
  JSON.stringify({
    result: "fixed",
    outcomes: [{ number: 1, status: "fixed", commit: FIXED }],
  }),
);

type Move = (head: string, status?: string) => void;
export type Reply = (move: Move) => string | Error;

export const failure = (extra: Record<string, unknown> = {}) => ({
  passed: false,
  kind: "introduced",
  check: "check-01",
  command: "npm run lint",
  finding: FAILED_OUTPUT,
  output: FAILED_OUTPUT,
  ...extra,
});

// A review whose fix turn commits FIXED and whose repair turn replies `repair`, with the coordinator's checks giving
// each verdict in turn, one for each head they are asked about.
export async function reviewWith(
  verdicts: unknown[],
  {
    // The commits above the reviewed one, oldest first: the fix turn commits all but the last, the repair the last.
    chain = [FIXED, REPAIRED],
    repair = (move) => {
      move(chain.at(-1)!);
      return "done";
    },
    context = {},
    signal,
    list = LIST,
    fix = FIX,
    log = () => "",
    turns,
  }: {
    chain?: string[];
    list?: string;
    fix?: string;
    // The paths `git log --name-only -z` prints for a range, given as `from..to`: each path ends with a NUL, and a commit
    // without a path adds nothing.
    log?: (range: string) => string;
    repair?: Reply;
    // The replies of the turns after the review's own, in place of the list, the fix and the repair.
    turns?: Reply[];
    context?: Partial<PhaseContext>;
    signal?: AbortSignal;
  } = {},
) {
  const prompts: string[] = [];
  // The depth of each session a turn was resumed from: 0 is the review's own, 1 the list turn's, 2 the fix turn's.
  const resumedFrom: number[] = [];
  // Whether each resumed turn launched with a result schema.
  const schemaFlags: boolean[] = [];
  const asked: string[] = [];
  const records: FixChecksRecord[] = [];
  const commands: string[] = [];
  const replies: Array<Reply> = turns ?? [
    () => list,
    (move) => {
      move(chain.at(-2)!);
      return fix;
    },
    repair,
  ];
  // Each later turn is a `sandbox.run` that resumes the review's session by its id; the session id is the one id of the
  // first turn, so the depth only counts the turns before it.
  const answer = async (prompt: string, depth: number) => {
    resumedFrom.push(depth);
    prompts.push(prompt);
    const reply = replies[prompts.length - 1]?.(move);
    if (reply === undefined) throw new Error("no turn scripted");
    if (reply instanceof Error)
      throw Object.assign(reply, { name: "AgentError" });
    return turn(reply);
  };
  const turn = (stdout: string): object => ({
    stdout,
    commits: [],
    iterations: [{ sessionId: "sess-1" }],
    // Present because the session can be resumed; a turn that used it would keep the first turn's launch flags.
    resume: async () => {
      throw new Error("a later turn must resume through sandbox.run");
    },
  });
  const harness = await agentPhaseHarness(
    (async (options: {
      agent: {
        buildPrintCommand: (input: {
          prompt: string;
          dangerouslySkipPermissions: boolean;
        }) => { command: string };
      };
      prompt?: string;
      resumeSession?: string;
    }) => {
      if (options.resumeSession === undefined) return turn("Reviewed.");
      schemaFlags.push(
        /--json-schema/u.test(
          options.agent.buildPrintCommand({
            prompt: "P",
            dangerouslySkipPermissions: true,
          }).command,
        ),
      );
      return answer(options.prompt!, resumedFrom.length);
    }) as never,
    { provider: "claude" },
  );
  const move: Move = (head, status = "") => {
    harness.sandbox.head = head;
    harness.sandbox.status = status;
  };
  harness.state.probeResult = (command) => {
    commands.push(command);
    if (command.startsWith("git rev-list")) {
      const [from, to] = command.split(" ").at(-1)!.split("..") as [
        string,
        string,
      ];
      const line = [harness.head, ...chain];
      const [a, b] = [line.indexOf(from), line.indexOf(to)];
      const between = a >= 0 && b > a ? line.slice(a + 1, b + 1) : [];
      return { exitCode: 0, stdout: `${between.join("\n")}\n`, stderr: "" };
    }
    if (command.startsWith("git log --diff-merges=separate --name-only"))
      return {
        exitCode: 0,
        stdout: log(command.split(" ").at(-1)!),
        stderr: "",
      };
    if (command.startsWith("git reset --hard"))
      move(command.split(" ").at(-1)!);
    return { exitCode: 0, stdout: "factory-heredoc-probe\n", stderr: "" };
  };
  try {
    const result = (await harness.runner.run("review", {
      ...harness.context,
      prReview: true,
      checkFixes: async (head: string) => {
        asked.push(head);
        return verdicts[asked.length - 1] as never;
      },
      recordFixChecks: async (record: FixChecksRecord) => {
        records.push(record);
      },
      ...context,
      ...(signal ? { signal } : {}),
    } as never)) as {
      head: string;
      findings: Array<{ disposition: string; reason?: string }>;
    };
    return {
      result,
      prompts,
      resumedFrom,
      schemaFlags,
      asked,
      records,
      commands,
      reviewed: harness.head,
      dispositions: result.findings.map(({ disposition }) => disposition),
      reasons: result.findings.map(({ reason }) => reason),
    };
  } finally {
    await harness.cleanup();
  }
}
