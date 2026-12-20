// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// The configured checks on a pull request review's fix commits run inside the review turn's source git guard (ADR 0019).
// A failed check must not leave a new ref in the source repository, or the guard fails the review phase and the finished
// review is lost. Real guard on a real git repository, the runner's real review turns, the engine's real phase and check
// wiring; the model turns, the sandboxes and the check commands are scripted.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { makeCheckCorrection } from "./check-correction.ts";
import { makePhaseExecution } from "./phase-execution.ts";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import {
  fakeSandbox,
  fakeWorktrees,
  type FakeSandbox,
} from "./sandcastle-runner-fakes.ts";
import type { PhaseContext } from "./run-task-types.ts";

const FIXED = "9".repeat(40);
const REPAIRED = "6".repeat(40);

const finding = {
  axis: "spec",
  title: "Retry never stops",
  path: "src/a.ts",
  line: 12,
  body: "A revoked token retries forever.",
  severity: "required",
  confirmed: true,
};
const LIST = block(JSON.stringify({ result: "reviewed", findings: [finding] }));
const FIX = block(
  JSON.stringify({
    result: "fixed",
    outcomes: [{ number: 1, status: "fixed", commit: FIXED }],
  }),
);

interface Scenario {
  // The checks on a fix or repair head: which of the two fail.
  failing: string[];
  // Whether the saved run holds the passing check at the starting commit that every review starts from.
  passedAtStart?: boolean;
}

// One pull request review through the engine's phase closures and the runner's review turns. The nested checks run in
// the same runner, whose task sandboxes create the `-baseline` branch in the source repository for any baseline run.
async function review({ failing, passedAtStart = true }: Scenario) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-fix-guard-"));
  let sandbox: FakeSandbox | undefined;
  let repository = "";
  const baselines: string[] = [];
  let resumed = 0;
  let baseline: FakeSandbox | undefined;
  // The baseline's checks run in a worktree of their own, at the starting commit.
  const worktrees = fakeWorktrees((worktree) =>
    worktree === 0 ? sandbox! : baseline!,
  );
  // Each later turn resumes the review's session through `sandbox.run` with its session id.
  const next = async () => {
    resumed += 1;
    if (resumed === 2) move(FIXED);
    if (resumed === 3) move(REPAIRED);
    return turn([LIST, FIX, "done"][resumed - 1]!);
  };
  const turn = (stdout: string): object => ({
    stdout,
    commits: [],
    iterations: [{ sessionId: "sess-1" }],
    resume: next,
  });
  const harness = await agentPhaseHarness(
    (async (options: { resumeSession?: string }) =>
      options.resumeSession === undefined
        ? turn("Reviewed.")
        : next()) as never,
    {
      provider: "claude",
      // A native sandbox: the runner keeps the baseline branch it creates.
      requiresTerminationConfirmation: () => true,
      createWorktreeImpl: async (options) => {
        const strategy = options.branchStrategy;
        if ("branch" in strategy && strategy.branch.endsWith("-baseline")) {
          // What Sandcastle does for a baseline worktree, which the runner keeps once native execution has started.
          git(repository, "branch", strategy.branch, strategy.baseBranch!);
          baselines.push(strategy.branch);
        }
        return worktrees.createWorktreeImpl(options);
      },
    },
  );
  sandbox = harness.sandbox;
  repository = harness.runner.sourceRepositoryPath;
  const answer = (command: string, head: () => string) => {
    if (!command.endsWith(" npm test")) return undefined;
    return failing.includes(head())
      ? { exitCode: 1, stdout: "src/a.ts is too long\n", stderr: "" }
      : { exitCode: 0, stdout: "", stderr: "" };
  };
  baseline = fakeSandbox({
    head: harness.head,
    answer: (command) => answer(command, () => baseline!.head),
  });
  const move = (head: string) => {
    harness.sandbox.head = head;
    harness.sandbox.status = "";
  };
  harness.state.probeResult = (command) => {
    if (command.startsWith("git rev-list")) {
      const range = command.split(" ").at(-1)!;
      const answers: Record<string, string> = {
        [`${harness.head}..${FIXED}`]: FIXED,
        [`${harness.head}..${REPAIRED}`]: `${FIXED}\n${REPAIRED}`,
        [`${FIXED}..${REPAIRED}`]: REPAIRED,
      };
      return { exitCode: 0, stdout: `${answers[range] ?? ""}\n`, stderr: "" };
    }
    if (command.startsWith("git reset --hard")) move(harness.head);
    const checked = answer(command, () => harness.sandbox.head);
    if (checked) return checked;
    return { exitCode: 0, stdout: "factory-heredoc-probe\n", stderr: "" };
  };
  const state = {
    taskId: "review-pr-7",
    status: "running",
    currentHead: harness.head,
    startingCommit: harness.head,
    correctionCycles: 0,
    history: [],
    checkAttempts: passedAtStart
      ? [
          {
            attempt: 1,
            head: harness.head,
            result: "passed",
            findings: [],
            diagnostics: [],
          },
        ]
      : [],
    events: [] as unknown[],
    reviewedHeads: [],
    pullRequestReview: { number: 7, branch: "factory/original" },
    executionConfig: { checkCommands: ["npm test"] },
  };
  const task = {
    id: state.taskId,
    title: "Review it",
    request: "r",
    input: { head: harness.head },
  };
  const phaseRunner = {
    run: (name: "checks" | "review", context: PhaseContext) =>
      harness.runner.run(name, { ...harness.context, ...context } as never),
  };
  let fixChecks: (head: string) => Promise<never>;
  const { phase, recordSourceGitNotes } = makePhaseExecution({
    state: state as never,
    statePath: join(stateDirectory, "state.json"),
    stateDirectory,
    task,
    options: {},
    phaseRunner: phaseRunner as never,
    publication: { closes: "#7" },
    acceptOnce: () => undefined,
    observe: () => {},
    observationIdentity: () => ({}),
    phaseObservation: () => undefined,
    checkFixes: (head) => fixChecks(head),
  });
  const correction = makeCheckCorrection({
    phaseRunner: phaseRunner as never,
    task,
    state: state as never,
    statePath: join(stateDirectory, "state.json"),
    publication: {},
    phase,
    phaseObservation: () => undefined,
    recordSourceGitNotes,
  });
  fixChecks = correction.fixChecks as never;
  try {
    const outcome = await phase("review", { head: harness.head }).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    return {
      ...outcome,
      baselines,
      branches: git(repository, "branch", "--format=%(refname:short)").split(
        "\n",
      ),
      attempts: state.checkAttempts as {
        head: string;
        result: string;
        attribution?: { attribution: string; reason?: string }[];
      }[],
      events: state.events as { type: string; repair?: unknown }[],
    };
  } finally {
    await harness.cleanup();
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

test("fix commits whose checks fail are repaired inside the review turn without a baseline run, so the source git guard sees no new ref", async () => {
  const done = await review({ failing: [FIXED] });
  assert.equal(
    (done as { error?: unknown }).error,
    undefined,
    String((done as { error?: unknown }).error),
  );
  const { result } = done as { result: { head: string } };
  assert.equal(result.head, REPAIRED);
  assert.deepEqual(done.baselines, []);
  assert.equal(
    done.branches.some((branch) => branch.endsWith("-baseline")),
    false,
  );
  const failed = done.attempts.find(({ head }) => head === FIXED)!;
  assert.deepEqual(
    failed.attribution?.map(({ attribution }) => attribution),
    ["introduced"],
  );
  assert.equal(
    done.events.some(({ type }) => type === "review-fix-checks"),
    true,
  );
});

test("fix commits whose checks still fail after the repair are discarded and the finished review is returned", async () => {
  const done = await review({ failing: [FIXED, REPAIRED] });
  assert.equal(
    (done as { error?: unknown }).error,
    undefined,
    String((done as { error?: unknown }).error),
  );
  assert.equal(
    (done as { result: { head: string } }).result.head,
    done.attempts[0]!.head,
  );
  assert.deepEqual(done.baselines, []);
});

test("without a saved passing check at the starting commit the failure is unknown, so it gets no repair, and still no baseline is run", async () => {
  const done = await review({ failing: [FIXED], passedAtStart: false });
  assert.equal(
    (done as { error?: unknown }).error,
    undefined,
    String((done as { error?: unknown }).error),
  );
  assert.deepEqual(done.baselines, []);
  const failed = done.attempts.find(({ head }) => head === FIXED)!;
  assert.deepEqual(
    failed.attribution?.map(({ attribution }) => attribution),
    ["unknown"],
  );
  const event = done.events.find(({ type }) => type === "review-fix-checks");
  assert.deepEqual(event?.repair, { ran: false, why: "not-introduced" });
});
